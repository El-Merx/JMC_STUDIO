package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime"
	"time"
)

type GPU struct {
	Name            string `json:"name"`
	Vendor          uint32 `json:"vendor"`
	DedicatedMemory uint64 `json:"dedicatedMemory"`
	SharedMemory    uint64 `json:"sharedMemory"`
	Software        bool   `json:"software"`
}
type MixFormat struct {
	Channels           uint16 `json:"channels"`
	SampleRate         uint32 `json:"sampleRate"`
	BitsPerSample      uint16 `json:"bitsPerSample"`
	DefaultPeriod100ns int64  `json:"defaultPeriod100ns"`
	MinimumPeriod100ns int64  `json:"minimumPeriod100ns"`
}
type Report struct {
	Protocol        int        `json:"protocol"`
	OS              string     `json:"os"`
	Arch            string     `json:"arch"`
	LogicalCPU      int        `json:"logicalCpu"`
	MemoryTotal     *uint64    `json:"memoryTotal"`
	MemoryAvailable *uint64    `json:"memoryAvailable"`
	DiskAvailable   *uint64    `json:"diskAvailable"`
	WasapiCapture   *MixFormat `json:"wasapiCapture"`
	WasapiRender    *MixFormat `json:"wasapiRender"`
	MIDIInputs      *uint32    `json:"midiInputs"`
	MIDIOutputs     *uint32    `json:"midiOutputs"`
	AudioInputs     *uint32    `json:"audioInputs"`
	AudioOutputs    *uint32    `json:"audioOutputs"`
	GPUs            []GPU      `json:"gpus"`
	GPUStatus       string     `json:"gpuStatus"`
	ASIORegistered  *uint32    `json:"asioRegistered"`
	AudioStatus     string     `json:"audioStatus"`
	CapturedAt      string     `json:"capturedAt"`
}

func report() Report {
	r := Report{Protocol: 1, OS: runtime.GOOS, Arch: runtime.GOARCH, LogicalCPU: runtime.NumCPU(), CapturedAt: time.Now().UTC().Format(time.RFC3339Nano), AudioStatus: "No comprobado", GPUStatus: "DXGI no disponible en esta plataforma"}
	platform(&r)
	return r
}
func main() {
	if len(os.Args) > 1 && os.Args[1] == "process-wav" {
		p, e := parseParams(os.Args[2:])
		if e != nil {
			fmt.Fprintln(os.Stderr, e)
			os.Exit(2)
		}
		b, e := io.ReadAll(io.LimitReader(os.Stdin, maxWAV+1))
		if e != nil {
			fmt.Fprintln(os.Stderr, e)
			os.Exit(1)
		}
		out, e := processWAV(b, p)
		if e != nil {
			fmt.Fprintln(os.Stderr, e)
			os.Exit(2)
		}
		if _, e = os.Stdout.Write(out); e != nil {
			os.Exit(1)
		}
		return
	}

	if len(os.Args) != 2 || os.Args[1] != "diagnose" {
		fmt.Fprintln(os.Stderr, "Uso: jmc-native-core diagnose")
		os.Exit(2)
	}
	if err := json.NewEncoder(os.Stdout).Encode(report()); err != nil {
		os.Exit(1)
	}
}
