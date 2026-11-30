package main

import (
	"encoding/json"
	"runtime"
	"testing"
)

func TestReport(t *testing.T) {
	r := report()
	if r.Protocol != 1 || r.LogicalCPU < 1 || r.OS != runtime.GOOS || r.Arch != runtime.GOARCH {
		t.Fatalf("invalid report: %+v", r)
	}
	if r.MemoryTotal != nil && r.MemoryAvailable != nil && *r.MemoryAvailable > *r.MemoryTotal {
		t.Fatal("invalid memory")
	}
	if _, e := json.Marshal(r); e != nil {
		t.Fatal(e)
	}
}
func TestLinuxValues(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	r := report()
	if r.MemoryTotal == nil || r.MemoryAvailable == nil || r.DiskAvailable == nil {
		t.Fatal("missing native counters")
	}
	if r.AudioInputs != nil || r.AudioOutputs != nil {
		t.Fatal("invented Windows endpoints")
	}
}
