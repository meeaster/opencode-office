## Render in Office

Start with `bloodshot-new NEW-DIRECTORY` and work from its root. Use
`bloodshot-run FILM [options]` to build changed sources and run the film.
`bloodshot demo` uses the stock viewer's built-in films.

Batch frames in one process to reuse GPU setup and scene data:

```sh
BLOODSHOT_GPU_INFO=1 bloodshot-run celadon --stills target/picks --at f56,f57,f58 --size 1920x1080
```

For video use one `--render target/cut.mp4 --from f56 --to f116` invocation
for the range. Check stderr for a hardware `compute:` adapter and `trace: wgpu`
before claiming GPU path tracing. `llvmpipe` is software. For CPU path tracing
set `BLOODSHOT_TRACE=cpu`; the canvas still needs Vulkan.
