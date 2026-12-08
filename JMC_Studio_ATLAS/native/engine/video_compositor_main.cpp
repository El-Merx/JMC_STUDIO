// ATLAS D3D11 compositor, isolated from the audio engine. A persistent GPU
// device, shader, per-source texture and output texture are reused per job.
// CPU RGBA upload/readback is explicit; no claims of zero-copy or physical GPU
// performance. Only compatible layouts reach this optional export path.
#include <windows.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <wrl/client.h>
#include <fcntl.h>
#include <io.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>
#include <utility>
using Microsoft::WRL::ComPtr;

static const char* kShader=R"(
Texture2D<float4> Source : register(t0);
SamplerState LinearClamp : register(s0);
RWTexture2D<float4> Output : register(u0);
cbuffer Tile : register(b0) {
    uint4 Rect;
    float4 Geometry; // rendered source width/height, mirror, corner radius
    float4 Background;
};
[numthreads(8,8,1)]
void main(uint3 tid : SV_DispatchThreadID) {
    if (tid.x >= Rect.z || tid.y >= Rect.w) return;
    float2 p=float2(tid.xy)+0.5;
    float2 extent=float2(Rect.zw);
    float2 uv=(p-extent*0.5)/Geometry.xy+0.5;
    if(Geometry.z>0.5) uv.x=1.0-uv.x;
    float4 color=float4(22.0/255.0,27.0/255.0,33.0/255.0,1);
    if(all(uv>=0.0)&&all(uv<=1.0)) color=float4(Source.SampleLevel(LinearClamp,uv,0).rgb,1);
    float r=min(Geometry.w,min(extent.x,extent.y)*0.5);
    if(r>0 && (p.x<r||p.x>extent.x-r) && (p.y<r||p.y>extent.y-r)) {
        float2 center=clamp(p,r,extent-r);
        float covered=0;
        [unroll] for(uint yy=0;yy<4;++yy) {
            [unroll] for(uint xx=0;xx<4;++xx) {
                float2 d=float2(tid.xy)+(float2(xx,yy)+0.5)*0.25-center;
                covered+=dot(d,d)<=r*r ? 1.0 : 0.0;
            }
        }
        color=lerp(Background,color,covered/16.0);
    }
    Output[Rect.xy+tid.xy]=color;
}
)";
struct Tile { unsigned x,y,w,h,sw,sh; bool cover,mirror; float zoom; };
struct alignas(16) Params { uint32_t rect[4]; float geom[4], bg[4]; };
static void check(HRESULT h,const char* reason){if(FAILED(h))throw std::runtime_error(reason);}
static std::vector<std::string> split(const std::string& s) {
    std::vector<std::string> out;size_t start=0;
    for(;;){auto p=s.find(',',start);out.push_back(s.substr(start,p-start));if(p==std::string::npos)break;start=p+1;}
    return out;
}
static unsigned number(const std::string& s,unsigned lo,unsigned hi) {
    size_t n=0;auto v=std::stoull(s,&n);if(n!=s.size()||v<lo||v>hi)throw std::runtime_error("invalid integer");return static_cast<unsigned>(v);
}
static float decimal(const std::string& s,float lo,float hi) {
    size_t n=0;auto v=std::stof(s,&n);if(n!=s.size()||!std::isfinite(v)||v<lo||v>hi)throw std::runtime_error("invalid decimal");return v;
}
struct Gpu {
    ComPtr<ID3D11Device> device; ComPtr<ID3D11DeviceContext> ctx;
    ComPtr<ID3D11ComputeShader> shader; ComPtr<ID3D11SamplerState> sampler;
    ComPtr<ID3D11Buffer> cb; ComPtr<ID3D11Texture2D> output,staging;
    ComPtr<ID3D11UnorderedAccessView> uav;
    struct Input { Tile t; ComPtr<ID3D11Texture2D> tex; ComPtr<ID3D11ShaderResourceView> srv; };
    std::vector<Input> inputs;
    unsigned w=0,h=0;
    Gpu(bool warp) {
        D3D_FEATURE_LEVEL fl=D3D_FEATURE_LEVEL_11_0,actual{};
        check(D3D11CreateDevice(nullptr,warp?D3D_DRIVER_TYPE_WARP:D3D_DRIVER_TYPE_HARDWARE,nullptr,0,
              &fl,1,D3D11_SDK_VERSION,device.GetAddressOf(),&actual,ctx.GetAddressOf()),"D3D11 FL11 hardware unavailable");
        ComPtr<ID3DBlob> blob,errors;
        auto hr=D3DCompile(kShader,std::strlen(kShader),nullptr,nullptr,nullptr,"main","cs_5_0",
             D3DCOMPILE_OPTIMIZATION_LEVEL3,0,blob.GetAddressOf(),errors.GetAddressOf());
        if(FAILED(hr)){if(errors)std::cerr.write(static_cast<const char*>(errors->GetBufferPointer()),errors->GetBufferSize());throw std::runtime_error("HLSL compile failed");}
        check(device->CreateComputeShader(blob->GetBufferPointer(),blob->GetBufferSize(),nullptr,shader.GetAddressOf()),"CreateComputeShader failed");
        D3D11_SAMPLER_DESC sd{};sd.Filter=D3D11_FILTER_MIN_MAG_MIP_LINEAR;sd.AddressU=sd.AddressV=sd.AddressW=D3D11_TEXTURE_ADDRESS_CLAMP;
        sd.MaxAnisotropy=1;sd.ComparisonFunc=D3D11_COMPARISON_NEVER;sd.MaxLOD=D3D11_FLOAT32_MAX;
        check(device->CreateSamplerState(&sd,sampler.GetAddressOf()),"CreateSamplerState failed");
        D3D11_BUFFER_DESC bd{};bd.ByteWidth=sizeof(Params);bd.Usage=D3D11_USAGE_DEFAULT;bd.BindFlags=D3D11_BIND_CONSTANT_BUFFER;
        check(device->CreateBuffer(&bd,nullptr,cb.GetAddressOf()),"CreateBuffer failed");
    }
    static D3D11_TEXTURE2D_DESC desc(unsigned width,unsigned height) {
        D3D11_TEXTURE2D_DESC d{};d.Width=width;d.Height=height;d.MipLevels=1;d.ArraySize=1;
        d.Format=DXGI_FORMAT_R8G8B8A8_UNORM;d.SampleDesc.Count=1;d.Usage=D3D11_USAGE_DEFAULT;return d;
    }
    void init(unsigned width,unsigned height,const std::vector<Tile>& tiles){
        w=width;h=height;
        auto d=desc(w,h);d.BindFlags=D3D11_BIND_UNORDERED_ACCESS;
        check(device->CreateTexture2D(&d,nullptr,output.GetAddressOf()),"output texture failed");
        check(device->CreateUnorderedAccessView(output.Get(),nullptr,uav.GetAddressOf()),"output UAV failed");
        d.BindFlags=0;d.Usage=D3D11_USAGE_STAGING;d.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
        check(device->CreateTexture2D(&d,nullptr,staging.GetAddressOf()),"readback texture failed");
        for(auto t:tiles){
            Input in{};in.t=t;auto sd=desc(t.sw,t.sh);sd.BindFlags=D3D11_BIND_SHADER_RESOURCE;
            check(device->CreateTexture2D(&sd,nullptr,in.tex.GetAddressOf()),"source texture failed");
            check(device->CreateShaderResourceView(in.tex.Get(),nullptr,in.srv.GetAddressOf()),"source SRV failed");
            inputs.push_back(std::move(in));
        }
        ctx->CSSetShader(shader.Get(),nullptr,0);
        ID3D11SamplerState* ss=sampler.Get();ctx->CSSetSamplers(0,1,&ss);
        ID3D11Buffer* buffer=cb.Get();ctx->CSSetConstantBuffers(0,1,&buffer);
    }
    void frame(const std::array<float,4>& bg,float radius,std::vector<uint8_t>& scratch){
        ctx->ClearUnorderedAccessViewFloat(uav.Get(),bg.data());
        ID3D11UnorderedAccessView* out=uav.Get();ctx->CSSetUnorderedAccessViews(0,1,&out,nullptr);
        for(auto& in:inputs){
            const auto& t=in.t;size_t n=static_cast<size_t>(t.sw)*t.sh*4;
            if(std::fread(scratch.data(),1,n,stdin)!=n)throw std::runtime_error("truncated source frame");
            ctx->UpdateSubresource(in.tex.Get(),0,nullptr,scratch.data(),t.sw*4,0);
            const float sx=float(t.w)/t.sw,sy=float(t.h)/t.sh;
            const float scale=(t.cover?std::max(sx,sy):std::min(sx,sy))*t.zoom;
            Params params{{t.x,t.y,t.w,t.h},{t.sw*scale,t.sh*scale,t.mirror?1.0f:0.0f,radius},{bg[0],bg[1],bg[2],1}};
            ctx->UpdateSubresource(cb.Get(),0,nullptr,&params,0,0);
            ID3D11ShaderResourceView* src=in.srv.Get();ctx->CSSetShaderResources(0,1,&src);
            ctx->Dispatch((t.w+7)/8,(t.h+7)/8,1);
            src=nullptr;ctx->CSSetShaderResources(0,1,&src);
        }
        out=nullptr;ctx->CSSetUnorderedAccessViews(0,1,&out,nullptr);
        ctx->CopyResource(staging.Get(),output.Get());
        D3D11_MAPPED_SUBRESOURCE map{};
        check(ctx->Map(staging.Get(),0,D3D11_MAP_READ,0,&map),"D3D11 readback failed");
        bool ok=true;
        for(unsigned y=0;y<h;++y){const auto* p=static_cast<const uint8_t*>(map.pData)+size_t(y)*map.RowPitch;
            if(std::fwrite(p,1,size_t(w)*4,stdout)!=size_t(w)*4){ok=false;break;}}
        ctx->Unmap(staging.Get(),0);
        if(!ok||std::fflush(stdout)!=0)throw std::runtime_error("output pipe closed");
        check(device->GetDeviceRemovedReason(),"D3D11 device removed");
    }
};
int main(int argc,char** argv){
    try{
        bool warp=false,probe=false,compose=false;unsigned w=0,h=0,frames=0;float radius=0;
        std::array<float,4> bg{0,0,0,1};std::vector<Tile> tiles;size_t sum=0,maxFrame=0;
        for(int i=1;i<argc;++i){
            const std::string arg=argv[i];
            if(arg=="--warp")warp=true;else if(arg=="--probe")probe=true;else if(arg=="--compose")compose=true;
            else if(arg=="--canvas"&&i+1<argc){
                auto s=split(argv[++i]);if(s.size()!=5)throw std::runtime_error("canvas format");
                w=number(s[0],2,3840);h=number(s[1],2,3840);frames=number(s[2],1,216000);
                if(s[3].size()!=6||s[3].find_first_not_of("0123456789abcdefABCDEF")!=std::string::npos)throw std::runtime_error("color");
                auto color=std::stoul(s[3],nullptr,16);
                bg={float((color>>16)&255)/255,float((color>>8)&255)/255,float(color&255)/255,1};
                radius=decimal(s[4],0,40);
            }else if(arg=="--tile"&&i+1<argc){
                auto s=split(argv[++i]);if(s.size()!=9||tiles.size()>=8)throw std::runtime_error("tile format");
                Tile t{number(s[0],0,3839),number(s[1],0,3839),number(s[2],2,3840),number(s[3],2,3840),
                 number(s[4],2,3840),number(s[5],2,3840),number(s[6],0,1)==1,number(s[8],0,1)==1,decimal(s[7],1,3)};
                for(auto a:tiles)if(a.x<t.x+t.w&&t.x<a.x+a.w&&a.y<t.y+t.h&&t.y<a.y+a.h)throw std::runtime_error("overlapping tiles");
                size_t bytes=size_t(t.sw)*t.sh*4;sum+=bytes;maxFrame=std::max(maxFrame,bytes);tiles.push_back(t);
            }else throw std::runtime_error("invalid argument");
        }
        Gpu gpu(warp);
        if(probe&&!compose){std::cout<<(warp?"D3D11 WARP":"D3D11 hardware")<<std::endl;return 0;}
        if(!compose||!w||!h||!frames||tiles.empty()||sum+size_t(w)*h*8>128ull*1024*1024)throw std::runtime_error("composition memory budget exceeded or invalid configuration");
        for(auto t:tiles)if(t.x+t.w>w||t.y+t.h>h)throw std::runtime_error("tile outside canvas");
        _setmode(_fileno(stdin),_O_BINARY);_setmode(_fileno(stdout),_O_BINARY);
        std::vector<uint8_t> scratch(maxFrame);
        gpu.init(w,h,tiles);for(unsigned f=0;f<frames;++f)gpu.frame(bg,radius,scratch);
        return 0;
    }catch(const std::exception& e){std::cerr<<"ATLAS D3D11: "<<e.what()<<std::endl;return 2;}
}
