export function handle({ path, tools }) {
  if (path !== "/packages") { return new Response(null, { status: 404 }) }
  const packages = Object.entries(tools).map(([name, tool]) => ({
    name, installed: true, status: tool.version, origin: "Local", selection: "Home Manager",
    collection: tool.provenance.source, contributions: Object.keys(tool.bins),
    dependencies: [], integrations: [], issues: [],
  }))
  return Response.json({ packages }, { headers: { "Cache-Control": "no-store" } })
}
