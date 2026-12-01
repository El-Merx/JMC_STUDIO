#include "asio_contract.h"
#include "duplex_exchange.h"
#include <array>
#include <cassert>
#include <iostream>
#include <limits>
using namespace jmcsig;

int main() {
    // Fixed, power-of-two, and step-sized driver contracts.
    assert(negotiateAsioBlock(64, 64, 1024, 256, -1) == 64);
    assert(negotiateAsioBlock(192, 64, 1024, 256, -1) == 256);
    assert(negotiateAsioBlock(128, 128, 512, 256, 0) == 256);
    assert(negotiateAsioBlock(160, 64, 512, 256, 32) == 160);
    assert(negotiateAsioBlock(159, 64, 512, 256, 32) == 256);
    assert(negotiateAsioBlock(64, 0, 512, 256, -1) == 0);
    assert(negotiateAsioBlock(64, 64, 512, 200, -1) == 0);
    // Independent expected PCM bytes plus signed values and saturation.
    const uint8_t neg24[] = {0, 0, 0x80}, pos24[] = {0, 0, 0x40};
    assert(pcm24LE(neg24) == -1.0f && pcm24LE(pos24) == 0.5f);
    const uint8_t right24[] = {0, 0, 0x40, 0};
    assert(readAsioSample(right24, 27, 0) == 0.5f);
    assert(readAsioSample(neg24, 17, 0) == -1.0f);
    for (const int type : {16,17,18,19,20,24,25,26,27}) {
        std::array<uint8_t,16> pcm{};
        writeAsioSample(pcm.data(), type, 0, -0.5f);
        writeAsioSample(pcm.data(), type, 1, 0.25f);
        assert(readAsioSample(pcm.data(), type, 0) == -0.5f);
        assert(readAsioSample(pcm.data(), type, 1) == 0.25f);
        writeAsioSample(pcm.data(), type, 0, std::numeric_limits<float>::quiet_NaN());
        assert(readAsioSample(pcm.data(), type, 0) == 0.0f);
        writeAsioSample(pcm.data(), type, 0, 2.0f);
        assert(readAsioSample(pcm.data(), type, 0) > 0.99f && readAsioSample(pcm.data(), type, 0) <= 1.0f);
    }
    assert(asioSampleBytes(32) == 0);
    // Two-channel device callback: input cannot reach output unless a corresponding render block was submitted.
    DuplexExchange x(4, 2, 2, 2);
    const float input[8] = {1,0,1,0,1,0,1,0};
    const float stereo[8] = {0.125f,-0.25f,0.125f,-0.25f,0.125f,-0.25f,0.125f,-0.25f};
    float output[8], capture[8];
    uint64_t seq = 0;
    x.process(input,output,4,2,2,0);
    assert(x.silentBlocks == 1 && output[0] == 0 && output[1] == 0);
    assert(x.readCapture(seq,capture) && seq == 0 && capture[0] == 1 && capture[1] == 0);
    assert(x.submitOutput(2,stereo));
    assert(!x.submitOutput(2,stereo));
    x.process(input,output,4,2,2,4);
    assert(output[0] == 0 && output[1] == 0);
    x.process(input,output,4,2,2,8);
    assert(output[0] == 0.125f && output[1] == -0.25f);
    assert(x.audibleLeftBlocks == 1 && x.audibleRightBlocks == 1);
    assert(x.submitOutput(3,stereo));
    assert(x.submitOutput(5,stereo));
    assert(!x.submitOutput(6,stereo) && x.outputDrops == 1);
    x.process(input,output,4,2,2,16);
    assert(x.lateOutput == 1 && output[0] == 0 && x.captureDrops == 1);
    x.process(input,output,4,2,2,20);
    assert(output[0] == 0.125f && output[1] == -0.25f);
    assert(x.callbackBlocks == 5 && x.renderedBlocks == 2 && x.silentBlocks == 3);
    assert(!x.submitOutput(4,stereo) && !x.submitOutput(15,stereo));
    std::array<uint8_t,duplexHeaderBytes> wire{};
    encodeDuplexHeader(wire.data(),4,2,0x100000001ull);
    assert(validDuplexHeader(wire.data(),4,2) && get64(wire.data()+16) == 0x100000001ull);
    assert(!validDuplexHeader(wire.data(),8,2));
    std::cout << "FOUNDATION_NATIVE_CONTRACT PASS: negotiation, PCM, stereo, sequence, bounded queues, safe silence\n";
}
