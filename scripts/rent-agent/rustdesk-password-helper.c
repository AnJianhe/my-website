/*
 * CATHE RUSTDESK PASSWORD HELPER
 *
 * Why: RustDesk's own CLI only accepts `--password` when installed AND euid 0.
 * The tenant-level rent-agent cannot satisfy that. This tiny root helper does
 * one thing only: read one 12-char lowercase hex code from stdin and exec the
 * fixed RustDesk binary with --password. No arguments, no paths, no shell.
 *
 * Build (macOS): clang -O2 -Wall -Wextra -Werror -o rustdesk-password-helper rustdesk-password-helper.c
 * Install root-owned mode 4755 using install-rustdesk-password-helper.command.
 *
 * Security note: setuid root deliberately. The tenant already controls the
 * macOS account and the RustDesk session is exposed to that tenant; this helper
 * does not grant more than controlling RustDesk's permanent password. It must
 * live in a root-owned directory and never be writable by the tenant.
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

static const char RUSTDESK_BIN[] = "/Applications/RustDesk.app/Contents/MacOS/rustdesk";

int main(int argc, char **argv) {
    (void)argv;
    if (argc != 1) {
        fputs("usage: rustdesk-password-helper < 12-hex-code\n", stderr);
        return 64;
    }
    if (geteuid() != 0) {
        fputs("rustdesk-password-helper: not installed setuid root\n", stderr);
        return 70;
    }
    if (access(RUSTDESK_BIN, X_OK) != 0) {
        fputs("rustdesk-password-helper: RustDesk app binary not executable\n", stderr);
        return 69;
    }

    char input[96];
    if (fgets(input, sizeof(input), stdin) == NULL) {
        fputs("rustdesk-password-helper: missing password on stdin\n", stderr);
        return 65;
    }
    /* Exactly 12 lowercase hex chars followed by the line ending only. */
    int newline = -1;
    for (int i = 0; i < (int)sizeof(input); i++) {
        if (input[i] == '\n' || input[i] == '\0') {
            newline = i;
            break;
        }
    }
    int ok = newline == 12;
    for (int i = 0; ok && i < 12; i++) {
        char c = input[i];
        ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
    }
    if (!ok) {
        memset(input, 0, sizeof(input));
        fputs("rustdesk-password-helper: invalid password format\n", stderr);
        return 65;
    }
    input[12] = '\0';

    if (unsetenv("DYLD_INSERT_LIBRARIES") != 0 ||
        unsetenv("DYLD_LIBRARY_PATH") != 0 ||
        unsetenv("DYLD_FRAMEWORK_PATH") != 0) {
        fputs("rustdesk-password-helper: cannot sanitize environment\n", stderr);
        memset(input, 0, sizeof(input));
        return 70;
    }
    char *const child_argv[] = {"rustdesk", "--password", input, NULL};
    execve(RUSTDESK_BIN, child_argv, environ);
    fprintf(stderr, "rustdesk-password-helper: exec RustDesk failed: %s\n", strerror(errno));
    memset(input, 0, sizeof(input));
    return 71;
}
