//go:build linux

package main

import (
	"bufio"
	"os"
	"strconv"
	"strings"
	"syscall"
)

func platform(r *Report) {
	if f, e := os.Open("/proc/meminfo"); e == nil {
		defer f.Close()
		s := bufio.NewScanner(f)
		for s.Scan() {
			a := strings.Fields(s.Text())
			if len(a) < 3 || a[2] != "kB" {
				continue
			}
			v, e := strconv.ParseUint(a[1], 10, 64)
			if e != nil {
				continue
			}
			v *= 1024
			switch a[0] {
			case "MemTotal:":
				r.MemoryTotal = &v
			case "MemAvailable:":
				r.MemoryAvailable = &v
			}
		}
	}
	var d syscall.Statfs_t
	if syscall.Statfs(".", &d) == nil {
		v := d.Bavail * uint64(d.Bsize)
		r.DiskAvailable = &v
	}
	r.AudioStatus = "MMDevice solo está disponible en Windows."
}
