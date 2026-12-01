//go:build !windows

package main

import "os/exec"

func hideProcessWindow(_ *exec.Cmd) {}

func showFatalGuiError(_, _ string) {}

func acquireSingleInstanceMutex(_ string) (func(), error) {
	return func() {}, nil
}

type bootstrapUI struct{}

func startBootstrapUI(_, _ string) *bootstrapUI { return &bootstrapUI{} }
func (u *bootstrapUI) Update(_, _ string, _ int) {}
func (u *bootstrapUI) Close()                    {}
