package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

//go:embed payload.zip
var payload []byte

func unpack(dst string) error {
	zr, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		name := filepath.FromSlash(f.Name)
		if !filepath.IsLocal(name) || strings.ContainsAny(f.Name, ":\\") || f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("ruta no permitida: %s", f.Name)
		}
		out := filepath.Join(dst, name)
		if f.FileInfo().IsDir() {
			if err = os.MkdirAll(out, 0700); err != nil {
				return err
			}
			continue
		}
		if err = os.MkdirAll(filepath.Dir(out), 0700); err != nil {
			return err
		}
		rd, e := f.Open()
		if e != nil {
			return e
		}
		wr, e := os.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			rd.Close()
			return e
		}
		_, e = io.Copy(wr, rd)
		ce := wr.Close()
		rd.Close()
		if e != nil {
			return e
		}
		if ce != nil {
			return ce
		}
	}
	return nil
}
func verify(dst string) error {
	manifest, err := os.ReadFile(filepath.Join(dst, "SHA256_FUENTE.txt"))
	if err != nil {
		return err
	}
	root := filepath.Join(dst, "JMC_Studio_ATLAS")
	seen := map[string]bool{}
	for _, line := range strings.Split(strings.TrimSpace(string(manifest)), "\n") {
		parts := strings.SplitN(strings.TrimSuffix(line, "\r"), "  ", 2)
		if len(parts) != 2 || len(parts[0]) != 64 || !filepath.IsLocal(filepath.FromSlash(parts[1])) || strings.ContainsAny(parts[1], "\\:") {
			return fmt.Errorf("manifiesto invalido")
		}
		key := strings.ToLower(parts[1])
		if seen[key] {
			return fmt.Errorf("duplicado %s", parts[1])
		}
		f, e := os.Open(filepath.Join(root, filepath.FromSlash(parts[1])))
		if e != nil {
			return e
		}
		h := sha256.New()
		_, e = io.Copy(h, f)
		ce := f.Close()
		if e != nil {
			return e
		}
		if ce != nil {
			return ce
		}
		if !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), parts[0]) {
			return fmt.Errorf("archivo alterado: %s", parts[1])
		}
		seen[key] = true
	}
	err = filepath.WalkDir(root, func(p string, d os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if d.IsDir() {
			return nil
		}
		rel, e := filepath.Rel(root, p)
		if e != nil {
			return e
		}
		if !seen[strings.ToLower(filepath.ToSlash(rel))] {
			return fmt.Errorf("archivo no incluido: %s", rel)
		}
		return nil
	})
	if err == nil {
		fmt.Printf("Integridad payload OK: %d archivos\n", len(seen))
	}
	return err
}
func run() error {
	fmt.Println("JMC Studio ATLAS 3.1.0 precompiled - Instalador")
	dir, err := os.MkdirTemp("", "JMC-ATLAS-Setup-")
	if err != nil {
		return err
	}
	// Retain extracted payload on failure for diagnosis; successful run removes staging.
	success := false
	defer func() {
		if success {
			_ = os.RemoveAll(dir)
		} else {
			fmt.Println("Staging preservado:", dir)
		}
	}()
	if err = unpack(dir); err != nil {
		return err
	}
	if err = verify(dir); err != nil {
		return err
	}
	if len(os.Args) == 2 && os.Args[1] == "--verify-only" {
		success = true
		return nil
	}
	if runtime.GOOS != "windows" {
		return fmt.Errorf("este instalador requiere Windows x64")
	}
	ps := filepath.Join(os.Getenv("WINDIR"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	args := []string{"-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", filepath.Join(dir, "Instalar_ATLAS.ps1")}
	if len(os.Args) == 2 && os.Args[1] == "--silent" {
		args = append(args, "-Silent")
	}
	cmd := exec.Command(ps, args...)
	cmd.Dir = dir
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	err = cmd.Run()
	success = err == nil
	return err
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "ERROR:", err)
		fmt.Println("Consulta %LOCALAPPDATA%\\JMCStudioAtlas-SetupLogs. Presiona Enter para cerrar.")
		if runtime.GOOS == "windows" && !(len(os.Args) == 2 && (os.Args[1] == "--silent" || os.Args[1] == "--verify-only")) {
			fmt.Scanln()
		}
		os.Exit(1)
	}
}
