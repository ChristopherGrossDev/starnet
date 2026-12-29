# Tradovate demo connector

This connector lets StarNet agents read and trade a **Tradovate demo (simulated money) account**.
It's a small local MCP server. StarNet connects to it like any other MCP connector.

It works with the **demo environment only**. No setting points it at a live account. Going live would
take a deliberate code change in `tradovate.js`, plus its own review.

## What agents can do

| Tool | What it does |
| --- | --- |
| `tradovate_accounts` | List your demo accounts and their ids |
| `tradovate_balance` | Net liquidation, P&L and margin for one account |
| `tradovate_positions` | Open positions, with contract names |
| `tradovate_orders` | Recent orders and their status |
| `tradovate_find_contract` | Look up a contract (`MESH7`) or list the contracts for a root (`MES`) |
| `tradovate_place_order` | Market, Limit, Stop or StopLimit order |
| `tradovate_cancel_order` | Cancel a working order |
| `tradovate_flatten_position` | Close the whole position in one contract |

There are no live price quotes yet. Tradovate streams market data over a separate WebSocket, and that data
has its own exchange licensing.

## Safety limits

These limits are enforced inside the connector, whatever an agent asks for:

- **Demo only.**
- **Contracts per order:** `TRADOVATE_MAX_QTY`, 1 by default.
- **Orders per day:** `TRADOVATE_MAX_ORDERS_PER_DAY`, 20 by default. The count comes from the audit log, so
  restarting the connector doesn't reset it.
- **Allowed symbols:** `TRADOVATE_ALLOWED_SYMBOLS`, for example `MES,MNQ`. Leave it empty to allow any symbol.
- **Order types:** only Market, Limit, Stop and StopLimit.
- **Automated flag:** every order is sent with `isAutomated: true`, as exchange rules require for orders placed by software.
- **Audit log:** every order attempt, sent or refused, is written to `connectors/tradovate/orders.jsonl`.
- **Network:** the connector listens on `127.0.0.1` only and requires its own token.

StarNet also asks for your approval before a connector tool runs. For the order tools, approve **once** each
time. Don't choose "always" if you want to see every order before it's sent.

## Setup (Windows, macOS or Linux)

1. **Get Tradovate API keys.** Log in to Tradovate's Web Trader. Open **Application Settings** (top right),
   then the **API Access** tab. Generate a key and save the client id (`cid`) and secret (`sec`). As of late 2026,
   Tradovate's API add-on costs $25 a month and requires a funded live account with at least $1,000. Check
   Tradovate's current terms before you pay.
2. **Add your credentials.** In this folder, copy `.env.example` to `.env` and fill it in. `.env` is git-ignored.
   Never paste these values into a chat, an agent prompt or an issue.
3. **Start the connector** from the repository root:
   ```
   node connectors/tradovate/server.js
   ```
   The first time it runs, it prints the MCP URL and a connector token. The token is saved in
   `connectors/tradovate/.connector-token`. Keep this window open while agents trade.
4. **Add it to StarNet.** Open **ABILITIES › MCP CONNECTORS** and add an HTTP connector:
   - URL: `http://127.0.0.1:8790/mcp`
   - Bearer token: the token from step 3
5. **Give it to a team.** Place the connector in the room whose agents should trade. Agents outside that room
   can't use it.
6. **Try it.** Ask an agent to list your demo accounts, then to buy 1 MES at market. Approve the order when
   StarNet asks, and check that the order appears in Tradovate's demo Web Trader.

## Tests

`node test/tradovate-connector.test.js` runs the connector against a fake Tradovate server. It's part of `npm run test:fast`.
