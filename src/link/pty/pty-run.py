"""Runs one program in a pseudo-terminal for the ui link (src/link/pty/pty.ts).

Usage: python3 pty-run.py <cols> <rows> <program> [args...]
stdin goes to the terminal, the terminal's output to stdout; fd 3 takes "<cols> <rows>\n" lines that resize
it. Exits with the program's exit code, or 128 + the signal that ended it.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_size(fd, cols, rows):
    if 1 <= cols <= 1000 and 1 <= rows <= 1000:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def main():
    if len(sys.argv) < 4:
        sys.stderr.write('usage: pty-run.py <cols> <rows> <program> [args...]\n')
        return 2
    cols, rows, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(argv[0], argv)
        except OSError as e:
            os.write(2, ('cannot run %s: %s\r\n' % (argv[0], e.strerror)).encode())
            os._exit(127)
    set_size(master, cols, rows)
    os.kill(pid, signal.SIGWINCH)
    control = 3
    try:
        os.fstat(control)
    except OSError:
        control = None
    readers = [master, 0] + ([control] if control is not None else [])
    pending = b''
    while True:
        try:
            ready, _, _ = select.select(readers, [], [])
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError as e:
                if e.errno != errno.EIO:
                    raise
                data = b''
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                readers.remove(0)
            else:
                os.write(master, data)
        if control is not None and control in ready:
            data = os.read(control, 1024)
            if not data:
                readers.remove(control)
                control = None
            else:
                pending += data
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    parts = line.split()
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        set_size(master, int(parts[0]), int(parts[1]))
                        os.kill(pid, signal.SIGWINCH)
                pending = pending[-64:]
    _, status = os.waitpid(pid, 0)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


if __name__ == '__main__':
    sys.exit(main())
