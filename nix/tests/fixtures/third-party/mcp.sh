set -eu
while IFS= read -r line; do
  jq -c '
    select(has("id")) |
    {jsonrpc:"2.0", id, result:
      (if .method == "initialize" then
         {protocolVersion:.params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:"ticker",version:"1"}}
       elif .method == "tools/list" then {tools:[{name:"tick",description:"Tick once",inputSchema:{type:"object",properties:{}}}]}
       elif .method == "tools/call" then {content:[{type:"text",text:"tick"}]}
       else {} end)}
  ' <<< "$line"
done
