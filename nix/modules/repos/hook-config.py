import json
import sys

import yaml

# Run the validated snapshot. Reopening the workspace file could run other hooks.
with open(".pre-commit-config.yaml", encoding="utf-8") as source:
    config = yaml.safe_load(source)
for repo in config["repos"]:
    meta = repo["repo"] == "meta"
    if not (meta or repo["repo"] == "local") or any(
        hook.get("language", "system" if meta else None) not in ("system", "unsupported")
        or hook.get("additional_dependencies")
        for hook in repo["hooks"]
    ):
        sys.exit("blocked: remote pre-commit hooks and hook environment installation")
json.dump(config, sys.stdout)
