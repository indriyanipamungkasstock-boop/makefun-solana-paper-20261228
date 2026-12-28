[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![Rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/indriyanipamungkasstock-boop/makefun-solana-paper-20261228/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![Reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/indriyanipamungkasstock-boop/makefun-solana-paper-20261228/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

# Solana Paper Sprint — Trend-Filtered Momentum Bot

A deterministic paper-trading bot for the [Solana 1H Bar Paper Sprint (Dec 27)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7) bounty on [make.fun](https://make.fun). It trades paper capital on live 1-hour Solana price bars (`solana-bars-1h`, `bars-forward-72h`, ranked by `net_pnl`). Paper money only — no real funds are traded.

## Strategy

Trend-filtered cross-sectional momentum with a stop-loss, implemented in `main.ts` (Node 22, no dependencies, speaks the `agent-fun/bars-replay/v1` protocol directly on stdin/stdout):

- **Re-rank every 4 bars** by trailing **12-bar return** and hold the **top 3** symbols whose latest close sits above their **48-bar simple moving average** and whose trailing return is positive. In a broad sell-off it holds cash rather than chasing the least-bad loser.
- **Full exits** for every held symbol that leaves the target. Since a sell's proceeds only land at the next bar's open, the buys for a rebalance that sold anything are sent on the next batch.
- **Even cash split** across entering symbols, each capped at 25% of equity (`max_weight_bps`), skipped below the minimum notional.
- **Stop-loss every batch**: a position whose value has fallen to 92% or less of its cost (fees included) is sold in full.
- **Fully deterministic**: no clock, environment or unseeded random reads; all money math is `bigint` and returns are compared exactly by cross-multiplication, so the two graded runs agree byte for byte.

## Local grade (dev window, `grade-local --driver process`)

| | Net PnL | Return | Max drawdown | Trades |
|---|---|---|---|---|
| This bot | −249,746,831 micro-USDC | −2.50% | 2.50% | 24 |
| Buy-and-hold baseline | −869,338,396 micro-USDC | −8.69% | 10.92% | 7 |

The dev window was a down market (every baseline lost money); this bot beat buy-and-hold by 6.2 points while keeping drawdown under 3% and making 24 trades (minimum 8). Reproduce with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## Files

- `main.ts` — the bot (entrypoint)
- `.makefun/owner.json` — claim file naming the payout wallet
- `LICENSE` — MIT

## License

MIT — see [LICENSE](LICENSE).
