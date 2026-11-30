package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strconv"
)

const maxWAV = 16 * 1024 * 1024

var le = binary.LittleEndian

// Offline, non-destructive PCM16. This is not a real-time audio callback or plug-in host.
type Params struct{ Gain, HPF, Threshold, Ratio float64 }

func parseParams(args []string) (Params, error) {
	var p Params
	if len(args) != 4 {
		return p, errors.New("Se requieren ganancia, HPF, umbral y ratio")
	}
	values := []*float64{&p.Gain, &p.HPF, &p.Threshold, &p.Ratio}
	limits := [][2]float64{{-24, 12}, {0, 500}, {-60, 0}, {1, 20}}
	for i, a := range args {
		v, e := strconv.ParseFloat(a, 64)
		if e != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < limits[i][0] || v > limits[i][1] {
			return p, fmt.Errorf("Parámetro %d inválido", i+1)
		}
		*values[i] = v
	}
	return p, nil
}
func processWAV(b []byte, p Params) ([]byte, error) {
	if len(b) < 44 || len(b) > maxWAV || string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" || uint64(le.Uint32(b[4:8]))+8 != uint64(len(b)) {
		return nil, errors.New("WAV RIFF inválido o superior a 16 MiB")
	}
	var fmtChunk, data []byte
	for at := 12; at < len(b); {
		if len(b)-at < 8 {
			return nil, errors.New("Cabecera de chunk truncada")
		}
		size := int(le.Uint32(b[at+4 : at+8]))
		if size > len(b)-at-8 {
			return nil, errors.New("Chunk truncado")
		}
		end := at + 8 + size
		switch string(b[at : at+4]) {
		case "fmt ":
			if fmtChunk != nil {
				return nil, errors.New("Formato duplicado")
			}
			fmtChunk = b[at+8 : end]
		case "data":
			if data != nil {
				return nil, errors.New("Datos duplicados")
			}
			data = b[at+8 : end]
		}
		at = end + size%2
		if at > len(b) {
			return nil, errors.New("Padding WAV ausente")
		}
	}
	if len(fmtChunk) < 16 || len(data) == 0 || le.Uint16(fmtChunk[:2]) != 1 || le.Uint16(fmtChunk[14:16]) != 16 {
		return nil, errors.New("Solo WAV PCM lineal de 16 bits")
	}
	ch := int(le.Uint16(fmtChunk[2:4]))
	rate := int(le.Uint32(fmtChunk[4:8]))
	if ch < 1 || ch > 2 || rate < 8000 || rate > 192000 || int(le.Uint16(fmtChunk[12:14])) != ch*2 || int(le.Uint32(fmtChunk[8:12])) != rate*ch*2 || len(data)%(ch*2) != 0 {
		return nil, errors.New("Formato WAV incompatible")
	}
	out := make([]byte, 44+len(data))
	copy(out[:4], "RIFF")
	le.PutUint32(out[4:8], uint32(len(out)-8))
	copy(out[8:16], "WAVEfmt ")
	le.PutUint32(out[16:20], 16)
	copy(out[20:36], fmtChunk[:16])
	copy(out[36:40], "data")
	le.PutUint32(out[40:44], uint32(len(data)))
	gain := math.Pow(10, p.Gain/20)
	threshold := math.Pow(10, p.Threshold/20)
	alpha := math.Exp(-2 * math.Pi * p.HPF / float64(rate))
	attack := math.Exp(-1 / (.010 * float64(rate)))
	release := math.Exp(-1 / (.100 * float64(rate)))
	var prevX, prevY, frame [2]float64
	gr := 1.0
	for i := 0; i < len(data); i += ch * 2 {
		peak := 0.0
		for c := 0; c < ch; c++ {
			x := float64(int16(le.Uint16(data[i+c*2:i+c*2+2]))) / 32768
			if p.HPF > 0 {
				y := alpha * (prevY[c] + x - prevX[c])
				prevX[c] = x
				prevY[c] = y
				x = y
			}
			frame[c] = x * gain
			peak = math.Max(peak, math.Abs(frame[c]))
		}
		target := 1.0
		if p.Ratio > 1 && peak > threshold {
			target = math.Pow(peak/threshold, 1/p.Ratio-1)
		}
		coef := release
		if target < gr {
			coef = attack
		}
		gr = target + coef*(gr-target)
		for c := 0; c < ch; c++ {
			v := math.Round(frame[c] * gr * 32768)
			v = math.Max(-32768, math.Min(32767, v))
			le.PutUint16(out[44+i+c*2:44+i+c*2+2], uint16(int16(v)))
		}
	}
	return out, nil
}
