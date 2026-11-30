class JmcInputProbe extends AudioWorkletProcessor { process(inputs){const n=inputs[0]?.length||0;if(n>0&&!this.sent){this.sent=true;this.port.postMessage(n)}return true} }
registerProcessor('jmc-input-probe-u1',JmcInputProbe);
