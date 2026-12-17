# Wait for the application to request a page before quitting the PTY.
import fcntl
import os
from pathlib import Path
import pty
import select
import struct
import termios

pid, fd = pty.fork()
if not pid:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 110, 0, 0))
    os.execlp("bun", "bun", "--no-install", os.environ["UI"])

search = Path.home() / "search"
while True:
    if select.select([fd], [], [], 0.5)[0]:
        try:
            if not os.read(fd, 65536):
                break
        except OSError as error:
            if error.errno != 5:
                raise
            break
    elif search.exists():
        os.write(fd, b"q")
raise SystemExit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
