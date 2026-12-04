/**
 * A second MCP scope on the same server, for someone else's agent.
 *
 * The token decides what a call may do: the owner's token answers a shell, and
 * the guest's token answers price data and a space to write in — no shell, and
 * no path outside that space. Neither token is in this app: both live in
 * root-only files on the server, and /admin only says where to read them.
 */
export const SHARE = {
  endpoint: "https://xecutr.cloud/mcp",
  space: "/srv/xecutr/brother",
  tokenFile: "/root/.mcp-brother-token",
  tokenCommand: "cat /root/.mcp-brother-token",
  tools: [
    "list_datasets — XBT, ETH, SOL, ADA, XRP at 1d and 4h, with row counts",
    "read_prices — candles as CSV (ts,o,h,l,c,v), up to 5,000 rows",
    "list_workspace — the files in the guest's space, with sizes",
    "read_workspace_file — one of them, by path",
    "write_workspace_file — code, notes, results; nothing outside the space",
  ],
  steps: [
    "In ChatGPT: Settings → Connectors → developer mode → add a custom connector.",
    "URL https://xecutr.cloud/mcp, authentication: API key / bearer token.",
    "The token is the value of that root-only file on the server — read it there and hand it over; it never travels through this app.",
    "Enable the connector for that chat's model in the same Connectors screen.",
  ],
  notes: [
    "The guest's tool list has no shell: run_command is refused by name for that token, so a shared token never becomes access to the server.",
    "Its writes stop at the shared space — four folders deep, one megabyte a file, and a path with “..” is refused.",
    "The price data is read-only: the Kraken candles already on the server and nothing else.",
    "A token that leaks is replaced by rewriting that one file and restarting the MCP bridge on the server.",
  ],
};
