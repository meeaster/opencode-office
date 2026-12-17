"""Run offline CLI fixtures without Internet sockets on the x86_64 test host."""
import ctypes
import errno
import os
import socket
import sys

# seccomp: allow socket(AF_UNIX, ...); deny other socket(2) families.
class Instruction(ctypes.Structure):
    _fields_ = [("op", ctypes.c_ushort), ("yes", ctypes.c_ubyte),
                ("no", ctypes.c_ubyte), ("value", ctypes.c_uint)]


class Program(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("code", ctypes.POINTER(Instruction))]


code = (Instruction * 6)(
    (0x20, 0, 0, 0), (0x15, 0, 3, 41),
    (0x20, 0, 0, 16), (0x15, 1, 0, socket.AF_UNIX),
    (0x06, 0, 0, 0x50000 | errno.EPERM), (0x06, 0, 0, 0x7fff0000))
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(38, 1, 0, 0, 0) or libc.prctl(22, 2, ctypes.byref(Program(len(code), code))):
    raise OSError(ctypes.get_errno(), "install fixture socket filter")
try:
    socket.socket()
except PermissionError:
    os.execvp(sys.argv[1], sys.argv[1:])
raise RuntimeError("Internet socket allowed")
