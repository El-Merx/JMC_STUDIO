package main

import (
	"bytes"
	"math"
	"testing"
)

func wav(samples []int16, channels uint16) []byte {
	b := make([]byte, 44+2*len(samples))
	copy(b, "RIFF")
	le.PutUint32(b[4:8], uint32(len(b)-8))
	copy(b[8:], "WAVEfmt ")
	le.PutUint32(b[16:20], 16)
	le.PutUint16(b[20:22], 1)
	le.PutUint16(b[22:24], channels)
	le.PutUint32(b[24:28], 48000)
	le.PutUint32(b[28:32], 48000*uint32(channels)*2)
	le.PutUint16(b[32:34], channels*2)
	le.PutUint16(b[34:36], 16)
	copy(b[36:], "data")
	le.PutUint32(b[40:44], uint32(2*len(samples)))
	for i, s := range samples {
		le.PutUint16(b[44+i*2:], uint16(s))
	}
	return b
}
func TestDSPUnityAndGain(t *testing.T) {
	b := wav([]int16{10000, -10000, 32767, -32768}, 2)
	original := append([]byte(nil), b...)
	out, e := processWAV(b, Params{0, 0, 0, 1})
	if e != nil || !bytes.Equal(b, out) || !bytes.Equal(b, original) {
		t.Fatal("unity or original failed", e)
	}
	out, e = processWAV(b, Params{-6.020599913, 0, 0, 1})
	if e != nil || math.Abs(float64(int16(le.Uint16(out[44:46])))-5000) > 1 {
		t.Fatal("gain failed", e)
	}
}
func TestDSPHighPassAndCompression(t *testing.T) {
	s := make([]int16, 48000)
	for i := range s {
		s[i] = 20000
	}
	b := wav(s, 1)
	out, e := processWAV(b, Params{0, 80, 0, 1})
	if e != nil || math.Abs(float64(int16(le.Uint16(out[len(out)-2:])))) > 2 {
		t.Fatal("DC rejection failed", e)
	}
	out, e = processWAV(b, Params{0, 0, -18, 4})
	if e != nil || int16(le.Uint16(out[len(out)-2:])) >= 10000 {
		t.Fatal("compression failed", e)
	}
}
func TestDSPRejectInvalid(t *testing.T) {
	b := wav([]int16{1, 2}, 1)
	for _, v := range [][]byte{[]byte("bad"), b[:len(b)-1]} {
		if _, e := processWAV(v, Params{0, 0, 0, 1}); e == nil {
			t.Fatal("accepted malformed WAV")
		}
	}
	if _, e := parseParams([]string{"NaN", "0", "0", "1"}); e == nil {
		t.Fatal("accepted nonfinite")
	}
}
