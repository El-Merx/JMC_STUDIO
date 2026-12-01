// Foundation QA only: an instrument with a non-default-active auxiliary output.
// Its constant stereo values make incorrect bus activation and summing observable.
#include "jmc_plugin_base.h"
#include <algorithm>
using namespace jmcref;
namespace {
class MultiOut final : public PluginBase {
public:
    MultiOut() : PluginBase({{0,"Level","",0.0,1.0,1.0,0,false}}, true, 0) {}
    int32 PLUGIN_API getBusCount(MediaType type, BusDirection dir) override {
        return type==kAudio && dir==kOutput ? 2 : PluginBase::getBusCount(type,dir);
    }
    tresult PLUGIN_API getBusInfo(MediaType type, BusDirection dir, int32 i, BusInfo& b) override {
        if(type==kAudio && dir==kOutput && i>=0 && i<2){
            b.mediaType=kAudio;b.direction=kOutput;b.channelCount=2;
            setStr128(b.name,i==0?"QA Main":"QA Aux");
            b.busType=i==0?kMain:kAux;
            b.flags=i==0?BusInfo::kDefaultActive:0;
            return kResultOk;
        }
        return PluginBase::getBusInfo(type,dir,i,b);
    }
    tresult PLUGIN_API getBusArrangement(BusDirection dir,int32 i,SpeakerArrangement& arr) override {
        if(dir==kOutput && i>=0 && i<2){arr=SpeakerArr::kStereo;return kResultOk;}
        return kInvalidArgument;
    }
    tresult PLUGIN_API setBusArrangements(SpeakerArrangement*,int32 ni,SpeakerArrangement* out,int32 no) override {
        return ni==0 && no==2 && out && out[0]==SpeakerArr::kStereo && out[1]==SpeakerArr::kStereo ? kResultTrue : kResultFalse;
    }
    tresult PLUGIN_API setupProcessing(ProcessSetup& s) override {
        setup_=true;return PluginBase::setupProcessing(s);
    }
    tresult PLUGIN_API activateBus(MediaType type,BusDirection dir,int32 i,TBool on) override {
        if(!setup_) return kResultFalse;
        if(type==kAudio && dir==kOutput && i>=0 && i<2) active_[i]=on!=0;
        return kResultOk;
    }
protected:
    tresult processAudio(ProcessData& d) override {
        for(int32 b=0;b<d.numOutputs && b<2;b++){
            for(int32 c=0;c<d.outputs[b].numChannels;c++){
                const float v=active_[b] ? static_cast<float>(plain(0)*(b==0 ? (c==0?.1:.2) : (c==0?.3:.4))) : 0;
                std::fill_n(d.outputs[b].channelBuffers32[c],d.numSamples,v);
            }
        }
        return kResultOk;
    }
private:
    bool setup_=false;bool active_[2]={false,false};
};
IComponent* create(){return new MultiOut();}
const ClassDesc kDesc={{'J','M','C','Q','A','M','u','l','t','i','O','u','t',0,0,1},"JMC QA MultiOut","Instrument|Synth","1.0.0",&create};
}
JMC_DEFINE_PLUGIN_ENTRYPOINTS(kDesc,"JMC Studio ATLAS QA")
