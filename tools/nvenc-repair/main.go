package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const release = "8.0.1"
const url = "https://github.com/GyanD/codexffmpeg/releases/download/8.0.1/ffmpeg-8.0.1-full_build.zip"
const hash = "467cde100a47ed4b03a897988aeb4a296890c1e2b2d2864204657d002bc5fb90"
const limit int64 = 512 << 20

var logw io.Writer = os.Stdout

func logf(f string, a ...any) { fmt.Fprintf(logw, f+"\n", a...) }
func download(dest string) error {
	client := &http.Client{Timeout: 20 * time.Minute}
	r, e := client.Get(url)
	if e != nil {
		return e
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", r.StatusCode)
	}
	if r.ContentLength > limit {
		return fmt.Errorf("archivo demasiado grande")
	}
	f, e := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	h := sha256.New()
	n, e := io.Copy(io.MultiWriter(f, h), io.LimitReader(r.Body, limit+1))
	ce := f.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	if n > limit {
		return fmt.Errorf("archivo demasiado grande")
	}
	sum := hex.EncodeToString(h.Sum(nil))
	logf("SHA256: %s; bytes: %d", sum, n)
	if sum != hash {
		return fmt.Errorf("SHA256 incorrecto; no se ejecutara")
	}
	return nil
}
func extract(archive, dir string) error {
	z, e := zip.OpenReader(archive)
	if e != nil {
		return e
	}
	defer z.Close()
	seen := map[string]bool{}
	prefix := "ffmpeg-8.0.1-full_build/"
	for _, f := range z.File {
		if !strings.HasPrefix(f.Name, prefix) {
			continue
		}
		rel := strings.TrimPrefix(f.Name, prefix)
		name := ""
		switch rel {
		case "bin/ffmpeg.exe":
			name = "ffmpeg.exe"
		case "bin/ffprobe.exe":
			name = "ffprobe.exe"
		default:
			if !strings.Contains(rel, "/") && (strings.HasPrefix(strings.ToUpper(rel), "LICENSE") || strings.HasPrefix(strings.ToUpper(rel), "COPYING") || strings.HasPrefix(strings.ToUpper(rel), "README")) {
				name = rel
			}
		}
		if name == "" {
			continue
		}
		if !f.Mode().IsRegular() || f.UncompressedSize64 > uint64(limit) || seen[strings.ToLower(name)] {
			return fmt.Errorf("entrada no valida: %s", f.Name)
		}
		seen[strings.ToLower(name)] = true
		in, e := f.Open()
		if e != nil {
			return e
		}
		out, e := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			in.Close()
			return e
		}
		n, e := io.Copy(out, io.LimitReader(in, limit+1))
		c := out.Close()
		in.Close()
		if e != nil {
			return e
		}
		if c != nil {
			return c
		}
		if n > limit || uint64(n) != f.UncompressedSize64 {
			return fmt.Errorf("tamano incorrecto")
		}
	}
	if !seen["ffmpeg.exe"] || !seen["ffprobe.exe"] {
		return fmt.Errorf("faltan ejecutables")
	}
	return nil
}
func run(exe string, args []string, input []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, exe, args...)
	if input != nil {
		c.Stdin = bytes.NewReader(input)
	}
	var out, errout bytes.Buffer
	c.Stdout = &out
	c.Stderr = &errout
	err := c.Run()
	logf("COMMAND %s %s", exe, strings.Join(args, " "))
	logf("STDERR: %s", errout.String())
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		logf("EXIT: %v", err)
		return nil, err
	}
	logf("EXIT: 0")
	return out.Bytes(), nil
}

type probe struct {
	Streams []struct {
		Codec  string `json:"codec_name"`
		Type   string `json:"codec_type"`
		Width  int    `json:"width"`
		Height int    `json:"height"`
		Frames string `json:"nb_read_frames"`
	} `json:"streams"`
}

func verify(b []byte) error {
	var p probe
	if e := json.Unmarshal(b, &p); e != nil {
		return e
	}
	if len(p.Streams) != 1 {
		return fmt.Errorf("cantidad de pistas inesperada")
	}
	s := p.Streams[0]
	if s.Codec != "h264" || s.Type != "video" || s.Width != 320 || s.Height != 240 || s.Frames != "30" {
		return fmt.Errorf("salida no valida: %+v", s)
	}
	return nil
}
func test(dir, tmp string) error {
	ff := filepath.Join(dir, "ffmpeg.exe")
	fp := filepath.Join(dir, "ffprobe.exe")
	dst := filepath.Join(tmp, "probe.mp4")
	raw := make([]byte, 320*240*4*30)
	for i := 0; i < len(raw); i += 4 {
		raw[i] = byte((i / 4) % 251)
		raw[i+1] = byte((i / 1280) % 239)
		raw[i+2] = 120
		raw[i+3] = 255
	}
	args := []string{"-hide_banner", "-nostdin", "-loglevel", "verbose", "-y", "-f", "rawvideo", "-pixel_format", "rgba", "-video_size", "320x240", "-framerate", "30", "-i", "pipe:0", "-an", "-filter_threads", "2", "-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-b:v", "1500000", "-maxrate", "3000000", "-bufsize", "3000000", "-g", "60", "-pix_fmt", "yuv420p", "-frames:v", "30", "-movflags", "+faststart", dst}
	if _, e := run(ff, args, raw); e != nil {
		return e
	}
	b, e := run(fp, []string{"-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,codec_type,width,height,nb_read_frames", "-of", "json", dst}, nil)
	if e != nil {
		return e
	}
	if e = verify(b); e != nil {
		return e
	}
	logf("MP4 H.264: 30 fotogramas verificados por FFprobe.")
	return nil
}
func repair(base string) error {
	if _, e := os.Stat(filepath.Join(base, "ffmpeg-config.json")); e != nil {
		return fmt.Errorf("no se encontro la configuracion principal de JMC: %w", e)
	}
	tools := filepath.Join(base, "tools")
	if e := os.MkdirAll(tools, 0700); e != nil {
		return e
	}
	tmp, e := os.MkdirTemp(tools, ".nvenc-download-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(tmp)
	archive := filepath.Join(tmp, "ffmpeg.zip")
	logf("Descargando FFmpeg 8.0.1 (aprox. 224 MB) desde Gyan...")
	if e = download(archive); e != nil {
		return e
	}
	stage := filepath.Join(tmp, "unpacked")
	if e = os.Mkdir(stage, 0700); e != nil {
		return e
	}
	if e = extract(archive, stage); e != nil {
		return e
	}
	if e = test(stage, tmp); e != nil {
		return fmt.Errorf("prueba NVENC: %w", e)
	}
	target := filepath.Join(tools, "nvenc-compat-8.0.1-"+time.Now().Format("20060102-150405.000"))
	if e = os.Rename(stage, target); e != nil {
		return e
	}
	config := filepath.Join(base, "nvenc-compat.json")
	data, e := json.MarshalIndent(map[string]string{"ffmpeg": filepath.Join(target, "ffmpeg.exe"), "release": "Gyan 8.0.1", "sha256Archive": hash, "verifiedAt": time.Now().Format(time.RFC3339)}, "", "  ")
	if e != nil {
		return e
	}
	pending, e := os.CreateTemp(base, "nvenc-compat-*.tmp")
	if e != nil {
		return e
	}
	pn := pending.Name()
	defer os.Remove(pn)
	_, e = pending.Write(data)
	if e != nil {
		pending.Close()
		return e
	}
	if e = pending.Sync(); e != nil {
		pending.Close()
		return e
	}
	if e = pending.Close(); e != nil {
		return e
	}
	if old, e := os.ReadFile(config); e == nil {
		backup := config + ".backup-" + time.Now().Format("20060102-150405.000")
		if e = os.WriteFile(backup, old, 0600); e != nil {
			return e
		}
		logf("Configuracion anterior respaldada: %s", backup)
	} else if !os.IsNotExist(e) {
		return e
	}
	if e = os.Rename(pn, config); e != nil {
		return e
	}
	logf("NVENC registrado en %s", config)
	return nil
}
func main() {
	reader := bufio.NewReader(os.Stdin)
	fmt.Println("JMC STUDIO ATLAS - Reparacion NVENC para Beta 3.0.1\nCierra JMC Studio y guarda tus proyectos.\nSe descargara FFmpeg 8.0.1 (aprox. 224 MB).\nNo modifica controladores, el programa ni FFmpeg principal.\nContinuar? [S/N]")
	s, _ := reader.ReadString('\n')
	if !strings.EqualFold(strings.TrimSpace(s), "s") {
		return
	}
	local := os.Getenv("LOCALAPPDATA")
	if local == "" {
		fmt.Println("LOCALAPPDATA no disponible")
		return
	}
	base := filepath.Join(local, "JMCStudioAtlas")
	logs := filepath.Join(base, "logs")
	if e := os.MkdirAll(logs, 0700); e != nil {
		fmt.Println(e)
		return
	}
	lf, e := os.CreateTemp(logs, "nvenc-repair-*.txt")
	if e != nil {
		fmt.Println(e)
		return
	}
	defer lf.Close()
	logw = io.MultiWriter(os.Stdout, lf)
	logf("Informe: %s", lf.Name())
	if e = repair(base); e != nil {
		logf("ERROR: %v. QSV y FFmpeg principal permanecen intactos.", e)
		fmt.Println("Enter para cerrar")
		reader.ReadString('\n')
		os.Exit(1)
	}
	logf("CORRECTO. Abre JMC Studio y selecciona NVIDIA NVENC en exportacion.")
	fmt.Println("Enter para cerrar")
	reader.ReadString('\n')
}
