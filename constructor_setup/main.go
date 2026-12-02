package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const installerVersion = "3.5.4"
const hotfixVersion = "3.5.4.2"

type setupOptions struct {
	verifyOnly bool
	silent     bool
	mode       string
	components string
	targetDir  string
	stagingDir string
}

func parseSetupArgs(args []string) (setupOptions, error) {
	opts := setupOptions{
		mode:       "Complete",
		components: "CompatNVENC,ReferenceVST3,SmartTools",
	}
	for _, raw := range args {
		a := strings.TrimSpace(raw)
		switch {
		case a == "--verify-only":
			opts.verifyOnly = true
		case a == "--silent" || a == "/S":
			opts.silent = true
		case strings.HasPrefix(a, "--target="):
			val := strings.TrimSpace(strings.TrimPrefix(a, "--target="))
			if val == "" {
				return opts, fmt.Errorf("la ruta --target no puede estar vacia")
			}
			opts.targetDir = val
		case strings.HasPrefix(a, "--staging="):
			val := strings.TrimSpace(strings.TrimPrefix(a, "--staging="))
			if val == "" {
				return opts, fmt.Errorf("la ruta --staging no puede estar vacia")
			}
			opts.stagingDir = val
		case strings.HasPrefix(a, "--mode="):
			val := strings.TrimPrefix(a, "--mode=")
			switch strings.ToLower(val) {
			case "essential", "esencial":
				opts.mode = "Essential"
			case "complete", "completa":
				opts.mode = "Complete"
			case "custom", "personalizada":
				opts.mode = "Custom"
			default:
				return opts, fmt.Errorf("modalidad no reconocida: %s (usa essential, complete o custom)", val)
			}
		case strings.HasPrefix(a, "--components="):
			val := strings.TrimPrefix(a, "--components=")
			for _, part := range strings.Split(val, ",") {
				p := strings.TrimSpace(part)
				if p == "" {
					continue
				}
				if p != "CompatNVENC" && p != "ReferenceVST3" && p != "SmartTools" && p != "None" {
					return opts, fmt.Errorf("componente opcional desconocido: %s", p)
				}
			}
			opts.components = val
		default:
			return opts, fmt.Errorf("argumento no admitido: %s", a)
		}
	}
	return opts, nil
}

func unpackBytes(archive []byte, dst string) error {
	return unpackBytesProgress(archive, dst, nil)
}

func unpackBytesProgress(archive []byte, dst string, onStep func(done, total int, name string)) error {
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return err
	}
	total := len(zr.File)
	for idx, f := range zr.File {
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
		if onStep != nil && (idx%8 == 0 || idx+1 == total) {
			onStep(idx+1, total, filepath.Base(name))
		}
	}
	return nil
}

func verifyManifestTree(manifestFile, root string, checkComplete bool) (int, error) {
	return verifyManifestTreeProgress(manifestFile, root, checkComplete, nil)
}

func verifyManifestTreeProgress(manifestFile, root string, checkComplete bool, onStep func(done, total int, rel string)) (int, error) {
	manifest, err := os.ReadFile(manifestFile)
	if err != nil {
		return 0, err
	}
	seen := map[string]bool{}
	lines := strings.Split(strings.TrimSpace(string(manifest)), "\n")
	if len(lines) == 1 && lines[0] == "" {
		return 0, fmt.Errorf("manifiesto vacio")
	}
	total := len(lines)
	for idx, line := range lines {
		parts := strings.SplitN(strings.TrimSuffix(line, "\r"), "  ", 2)
		if len(parts) != 2 || len(parts[0]) != 64 || !filepath.IsLocal(filepath.FromSlash(parts[1])) || strings.ContainsAny(parts[1], "\\:") {
			return 0, fmt.Errorf("manifiesto invalido")
		}
		key := strings.ToLower(parts[1])
		if seen[key] {
			return 0, fmt.Errorf("duplicado %s", parts[1])
		}
		f, e := os.Open(filepath.Join(root, filepath.FromSlash(parts[1])))
		if e != nil {
			return 0, e
		}
		h := sha256.New()
		_, e = io.Copy(h, f)
		ce := f.Close()
		if e != nil {
			return 0, e
		}
		if ce != nil {
			return 0, ce
		}
		if !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), parts[0]) {
			return 0, fmt.Errorf("archivo alterado: %s", parts[1])
		}
		seen[key] = true
		if onStep != nil && (idx%10 == 0 || idx+1 == total) {
			onStep(idx+1, total, filepath.Base(parts[1]))
		}
	}
	if checkComplete {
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
		if err != nil {
			return 0, err
		}
	}
	return len(seen), nil
}

func verify(dst string) error {
	return verifyProgress(dst, nil)
}

func verifyProgress(dst string, onStep func(done, total int, rel string)) error {
	count, err := verifyManifestTreeProgress(filepath.Join(dst, "SHA256_FUENTE.txt"), filepath.Join(dst, "JMC_Studio_ATLAS"), true, onStep)
	if err != nil {
		return err
	}
	scriptsManifest := filepath.Join(dst, "SHA256_SCRIPTS.txt")
	if _, statErr := os.Stat(scriptsManifest); statErr == nil {
		if _, err = verifyManifestTreeProgress(scriptsManifest, dst, false, nil); err != nil {
			return err
		}
	}
	fmt.Printf("Integridad payload OK: %d archivos verificados por SHA-256\n", count)
	return nil
}

func run() error {
	opts, err := parseSetupArgs(os.Args[1:])
	if err != nil {
		return err
	}
	if !opts.verifyOnly {
		releaseMutex, mErr := acquireSingleInstanceMutex("Local\\JMCStudioAtlasSetupBootstrap")
		if mErr != nil {
			return mErr
		}
		defer releaseMutex()
	}

	var ui *bootstrapUI
	if runtime.GOOS == "windows" && !opts.silent && !opts.verifyOnly {
		ui = startBootstrapUI("JMC Studio ATLAS "+installerVersion+" - Preparando instalacion ("+hotfixVersion+")", "Iniciando preparacion del instalador...")
		defer ui.Close()
	}

	fmt.Printf("JMC Studio ATLAS %s (Instalador %s) precompiled - Instalador Profesional (%s)\n", installerVersion, hotfixVersion, opts.mode)
	baseTemp := opts.stagingDir
	if baseTemp != "" {
		if err = os.MkdirAll(baseTemp, 0700); err != nil {
			return fmt.Errorf("no se pudo crear carpeta de extraccion --staging=%s: %w", baseTemp, err)
		}
	}
	dir, err := os.MkdirTemp(baseTemp, "JMC-ATLAS-Setup-")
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

	if ui != nil {
		ui.Update("Extrayendo archivos del instalador...", "Descomprimiendo distribucion precompilada de JMC Studio ATLAS...", 3)
	}
	if err = unpackBytesProgress(payload, dir, func(done, total int, name string) {
		if ui != nil && total > 0 {
			pct := 3 + (done*57)/total
			ui.Update(fmt.Sprintf("Extrayendo archivos (%d / %d)...", done, total), "Archivo: "+name, pct)
		}
	}); err != nil {
		return err
	}
	if ui != nil {
		ui.Update("Verificando integridad SHA-256...", "Comprobando firmas de integridad del paquete extraido...", 60)
	}
	if err = verifyProgress(dir, func(done, total int, rel string) {
		if ui != nil && total > 0 {
			pct := 60 + (done*35)/total
			ui.Update(fmt.Sprintf("Verificando integridad SHA-256 (%d / %d)...", done, total), "Comprobando: "+rel, pct)
		}
	}); err != nil {
		return err
	}
	if opts.verifyOnly {
		success = true
		return nil
	}
	if runtime.GOOS != "windows" || runtime.GOARCH != "amd64" {
		return fmt.Errorf("este instalador requiere Windows x64")
	}

	readyFile := filepath.Join(dir, ".ui-ready")
	ps := filepath.Join(os.Getenv("WINDIR"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	// IMPORTANT: Never pass -WindowStyle Hidden here! CREATE_NO_WINDOW in proc_windows.go
	// hides the console cleanly without suppressing WinForms GUI windows.
	args := []string{
		"-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
		"-File", filepath.Join(dir, "Instalar_ATLAS.ps1"),
		"-Mode", opts.mode,
		"-Components", opts.components,
		"-PreVerified",
		"-ReadyFile", readyFile,
	}
	if opts.targetDir != "" {
		args = append(args, "-TargetDir", opts.targetDir)
	}
	if opts.silent {
		args = append(args, "-Silent")
	}
	cmd := exec.Command(ps, args...)
	cmd.Dir = dir
	hideProcessWindow(cmd)

	if opts.silent {
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		err = cmd.Run()
		success = err == nil
		return err
	}

	if ui != nil {
		ui.Update("Abriendo asistente de instalacion...", "Iniciando interfaz grafica de JMC Studio ATLAS...", 98)
	}
	stopWatch := make(chan struct{})
	if ui != nil {
		go func() {
			ticker := time.NewTicker(80 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-stopWatch:
					return
				case <-ticker.C:
					if _, statErr := os.Stat(readyFile); statErr == nil {
						ui.Close()
						return
					}
				}
			}
		}()
	}

	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	err = cmd.Run()
	close(stopWatch)
	if ui != nil {
		ui.Close()
	}
	success = err == nil
	if err != nil {
		logDir := filepath.Join(os.Getenv("LOCALAPPDATA"), "JMCStudioAtlas-SetupLogs")
		_ = os.MkdirAll(logDir, 0700)
		logPath := filepath.Join(logDir, "setup-bootstrap-error.log")
		_ = os.WriteFile(logPath, outBuf.Bytes(), 0600)
		tail := strings.TrimSpace(outBuf.String())
		if len(tail) > 500 {
			tail = tail[len(tail)-500:]
		}
		if tail != "" {
			return fmt.Errorf("%v\n\nDetalle:\n%s\n\nRegistro: %s", err, tail, logPath)
		}
		return fmt.Errorf("%v\n\nRegistro: %s", err, logPath)
	}
	return nil
}

func main() {
	opts, _ := parseSetupArgs(os.Args[1:])
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "ERROR:", err)
		if runtime.GOOS == "windows" && !opts.silent && !opts.verifyOnly {
			showFatalGuiError(
				"JMC Studio ATLAS "+installerVersion+" - Error de instalacion",
				fmt.Sprintf("No se pudo completar la instalacion:\n\n%v", err),
			)
		}
		os.Exit(1)
	}
}
