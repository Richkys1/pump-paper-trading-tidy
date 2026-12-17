# Pump Paper Trading Tidy

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?ref=xmc7n7gx)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Richkys1/pump-paper-trading-tidy/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?ref=xmc7n7gx)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Richkys1/pump-paper-trading-tidy/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?ref=xmc7n7gx)

A buy-the-dip paper-trading bot for the Pump.fun 6H Paper Trading Sprint on
make.fun. Replay only, 10 SOL of paper capital — no real funds ever move.

The bot waits for a fresh coin that already proved people want it: it ran at
least 3.2× its first price, sits on a real SOL reserve of 14 or more, and has
drawn at least twenty-eight distinct buyers. Then it needs the pullback — price
down to somewhere between 58% and 82% of the peak, still well above where
the coin started — and signs that the dip is being bought rather than
abandoned: a reclaim of at least 6% off the trough with buyers dominating
the last dozen trades.

Entries scale in like a ladder, and the rungs get bigger as the coin gets
cheaper: 0.18 SOL first, then 0.28 if it dips another leg and reclaims
again, then 0.42 on a deeper leg. Averaging down only happens into strength
— every add needs its own bounce and buyer flow — and total exposure is
capped well inside the stake. On the way out it sells half at +18%, trails
the rest, cuts losers at −11%, and refuses to let a stale position squat in
one of the five slots.

The replay also wants round trips on at least twenty different coins. If the
pace of finished coins falls behind what a six-hour window needs, small
0.025 SOL filler dips keep the count moving without hogging slots. If the
account itself drops 12% from its peak, new main entries stop entirely —
staying inside the drawdown guardrail beats one more clever trade.

Entry for: https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?ref=xmc7n7gx
