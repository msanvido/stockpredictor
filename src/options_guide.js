/**
 * Options Picking Field Guide — 20 core concepts adapted from @mystcapital's
 * Options Field Guide, plus a live Picker Playbook driven by the active chain.
 *
 * Educational reference only — not financial advice.
 */

export const OPTIONS_GUIDE_CATEGORIES = [
  { key: 'all', label: 'All 20' },
  { key: 'pricing', label: 'Volatility & Premium' },
  { key: 'skew', label: 'Skew & Positioning' },
  { key: 'gamma', label: 'Dealer Gamma' },
  { key: 'greeks', label: 'Greeks & Tactics' },
];

export const OPTIONS_FIELD_GUIDE = [
  {
    num: '01',
    slug: 'expected-move',
    category: 'pricing',
    title: 'Expected Move',
    question: 'How far does the market expect price to move?',
    concept: 'Options premiums reflect how much movement the market is pricing in over a given time. The expected move estimates the size of that move, not its direction.',
    formula: 'S × IV × √(D / 365)',
    formulaNote: 'S = spot price · IV = annualized implied volatility · D = days to expiry.',
    takeaway: 'A range, not a prediction.',
    pick: 'Anchor strikes to the expected move: keep debit breakevens inside the range you expect, and place short strikes outside ±1σ if you expect range-bound action.',
    read: [
      'What it means: a $100K asset with a 5% expected move implies a rough $95K–$105K range.',
      'What it doesn’t mean: price can move far beyond this range.',
    ],
    matters: [
      'Target setting: put potential price targets in context.',
      'Volatility: compare the implied range with your own forecast.',
      'Risk: a statistical estimate is not a guaranteed boundary.',
    ],
  },
  {
    num: '02',
    slug: 'iv-crush',
    category: 'pricing',
    title: 'IV Crush',
    question: 'Why being right on direction can still lose money',
    concept: 'Implied volatility often rises before a major event as traders pay for uncertainty. Once the event passes, IV can collapse and drain the option’s premium—even if price moves your way.',
    formula: '+$3 spot · −$1 premium',
    formulaNote: 'A hypothetical call falls from $5 to $4 even as spot rises from $100 to $103.',
    takeaway: 'Right direction. Wrong premium.',
    pick: 'Avoid buying expensive short-dated single legs into known binary events unless you expect a move larger than what is priced in; consider post-event entries, longer expiries, or defined-risk premium selling.',
    read: [
      'Before the event: higher IV makes options more expensive.',
      'After the event: uncertainty resolves and IV may drop sharply.',
    ],
    matters: [
      'Watch event dates: CPI, earnings and major announcements can inflate premiums.',
      'Check the cost: judge the move against what is already priced in.',
      'Remember: price, IV and time all affect P&L.',
    ],
  },
  {
    num: '03',
    slug: 'dealer-hedging',
    category: 'gamma',
    title: 'Dealer Hedging',
    question: 'How options flow can reach the underlying market',
    concept: 'Market makers often hedge the directional risk of their options inventory using spot or futures. As option delta changes, dealers may adjust their hedge by buying or selling the underlying.',
    formula: '−0.40 → +0.40',
    formulaNote: 'A dealer short one call with 0.40 delta buys 0.40 units of the underlying to offset its initial delta.',
    takeaway: 'Options create real hedge flows.',
    pick: 'Treat large dealer-exposure strikes as potential flow magnets: expect hedging activity around them, but never assume they will hold as support or resistance.',
    read: [
      'Price moves: delta changes as the underlying moves.',
      'Hedge adjusts: the dealer may buy or sell more to restore neutrality.',
    ],
    matters: [
      'Track net exposure: gross option volume alone does not reveal hedge demand.',
      'Watch large strikes: concentrated positions can matter near expiry.',
      'Context first: dealers may hedge with other instruments or inventory.',
    ],
  },
  {
    num: '04',
    slug: 'implied-vs-realized',
    category: 'pricing',
    title: 'Implied vs. Realized Volatility',
    question: 'What the market priced in vs. what actually happened',
    concept: 'Implied volatility (IV) is inferred from option prices and reflects the market’s pricing of future uncertainty. Realized volatility (RV) measures how much price actually fluctuated over a completed period.',
    formula: '60% IV vs. 35% RV',
    formulaNote: 'Before the period, options implied 60% annualized volatility. The subsequent realized figure was 35%.',
    takeaway: 'Expectation meets reality.',
    pick: 'When IV is comfortably above RV, favor option sellers with defined risk (credit spreads, iron condors, covered calls). When RV exceeds IV, favor option buyers and debit spreads.',
    read: [
      'IV > RV: the market priced in more volatility than occurred.',
      'RV > IV: realized movement exceeded what options priced in.',
    ],
    matters: [
      'Compare consistently: match horizons and annualization conventions.',
      'Assess volatility pricing: consider whether realized movement may exceed premiums priced in.',
      'Mind the path: this comparison alone does not determine option profit.',
    ],
  },
  {
    num: '05',
    slug: 'volatility-skew',
    category: 'skew',
    title: 'Volatility Skew',
    question: 'Which side of the market is paying more for insurance?',
    concept: 'Options at different strikes can have different implied volatility, even with the same expiration. Skew shows how the market prices uncertainty across the downside and upside tails.',
    formula: '65% vs. 47%',
    formulaNote: 'A $90K strike has higher IV than a $110K strike. Downside protection is priced richer in IV terms.',
    takeaway: 'Not all strikes are priced equally.',
    pick: 'If downside IV is rich, favor call-side buys or put credit spreads (selling the expensive wing). If the call wing is rich, favor call credit spreads or put-side buys.',
    read: [
      'Steeper put skew: lower strikes carry higher IV; downside protection is relatively expensive.',
      'Call skew: higher strikes can command richer volatility instead.',
    ],
    matters: [
      'Gauge tail demand: see which wing carries a higher volatility premium.',
      'Compare expiries: skew differs by maturity and changes over time.',
      'Avoid assumptions: skew is not a directional forecast.',
    ],
  },
  {
    num: '06',
    slug: 'iv-rank-vs-percentile',
    category: 'pricing',
    title: 'IV Rank vs. Percentile',
    question: 'Is implied volatility actually high for this asset?',
    concept: 'IV rank measures where current IV sits between its historical low and high. IV percentile measures the share of historical observations below today’s IV.',
    formula: '50% rank · 80% pct.',
    formulaNote: 'Low 20%, high 80%, current 50%. If IV was below 50% on 80% of days, its percentile is 80%.',
    takeaway: 'Range and frequency are different.',
    pick: 'Use high IV rank/percentile as a bias toward premium selling and credit structures; use low readings as a bias toward long premium and debit structures.',
    read: [
      'IV rank: (Current IV − low) ÷ (high − low) × 100.',
      'IV percentile: days below current IV ÷ total observed days × 100.',
    ],
    matters: [
      'Account for outliers: one extreme spike can distort rank.',
      'Compare like with like: use the same lookback and IV series.',
      'Avoid shortcuts: high readings do not guarantee volatility will fall.',
    ],
  },
  {
    num: '07',
    slug: 'volatility-term-structure',
    category: 'pricing',
    title: 'Volatility Term Structure',
    question: 'Where along the calendar is uncertainty priced?',
    concept: 'The volatility term structure compares implied volatility across different expirations. A spike at one expiry often reflects uncertainty concentrated around that specific period.',
    formula: '72% at 7D',
    formulaNote: 'A near-dated option prices higher annualized volatility than later expirations in this hypothetical curve.',
    takeaway: 'Volatility has a calendar.',
    pick: 'Match expiry to your catalyst. If the front end is inverted and event-rich, avoid overpaying for short-dated single legs; favor longer expiry or defined-risk short-dated premium selling.',
    read: [
      'Upward curve: longer-dated IV is higher than nearer-dated IV.',
      'Inverted curve: near-term risk is priced more heavily than later risk.',
    ],
    matters: [
      'Locate event risk: compare expiries before and after a known catalyst.',
      'Choose a horizon: different maturities carry different volatility prices.',
      'Keep units straight: higher annualized IV is not always a larger total move.',
    ],
  },
  {
    num: '08',
    slug: 'volatility-risk-premium',
    category: 'pricing',
    title: 'Volatility Risk Premium',
    question: 'The price of insuring against uncertainty',
    concept: 'Options often embed a premium for bearing volatility risk, particularly in equity indices. The ex-post IV–RV spread is one rough way to visualize the premium. It is not guaranteed to be positive.',
    formula: '50% − 35% = 15 pts',
    formulaNote: 'A 15-volatility-point spread is an intuitive proxy; formal variance risk premiums use variance, not raw volatility.',
    takeaway: 'Insurance has a price—and risk.',
    pick: 'A positive spread favors selling defined-risk premium; a negative spread warns that option buyers were underpaying—favor buying convexity or debit spreads and avoid naked short volatility.',
    read: [
      'Positive spread: implied volatility exceeds subsequent realized volatility.',
      'Negative spread: unexpectedly large moves can overwhelm the premium.',
    ],
    matters: [
      'Understand pricing: protection buyers pay for transferring uncertainty.',
      'Recognize tail exposure: short-volatility trades can suffer large losses.',
      'No free edge: a positive spread does not ensure profitable execution.',
    ],
  },
  {
    num: '09',
    slug: 'gamma-exposure',
    category: 'gamma',
    title: 'Gamma Exposure (GEX)',
    question: 'How sensitive could dealer hedges be to a price move?',
    concept: 'Gamma exposure estimates how much an options portfolio’s delta changes as spot moves. Market-wide GEX models often combine gamma, contract size, open interest and assumptions about dealer positioning.',
    formula: 'Positive / negative',
    formulaNote: 'Positive net dealer gamma may produce countertrend hedging; negative net gamma may reinforce moves.',
    takeaway: 'Hedge sensitivity, not direction.',
    pick: 'Positive GEX/pinning: favor range trades, credit spreads and fading moves near walls. Negative GEX/amplifying: favor directional debit spreads or defined-risk options and expect faster moves.',
    read: [
      'Long gamma: hedging can involve selling rallies and buying dips.',
      'Short gamma: hedging can involve buying rallies and selling dips.',
    ],
    matters: [
      'Assess the regime: consider potential damping or amplification.',
      'Check methodology: GEX depends on assumptions about net dealer positions.',
      'Watch expiries: exposure changes as contracts expire or inventory shifts.',
    ],
  },
  {
    num: '10',
    slug: 'gamma-squeeze',
    category: 'gamma',
    title: 'Gamma Squeeze',
    question: 'When hedging can help fuel a rally',
    concept: 'When dealers are net short call gamma, a price rally can increase the positive delta of those calls. A dealer delta-hedging the short calls may need to buy more underlying, potentially reinforcing the rally.',
    formula: 'Price ↑ → hedge buys ↑',
    formulaNote: 'Additional hedging demand can amplify an initial move if net positioning and liquidity permit.',
    takeaway: 'A feedback loop, not a certainty.',
    pick: 'In short-gamma conditions, upside call spreads/debit calls can participate through crowded call walls—but size for reversal risk because hedges unwind when price turns or options expire.',
    read: [
      'Initial rally: price approaches heavily traded call strikes.',
      'Feedback: short-gamma hedgers may buy as prices rise.',
    ],
    matters: [
      'Check positioning: call volume alone does not prove dealers are short.',
      'Check liquidity: the impact depends on hedge size relative to the market.',
      'Expect reversals: hedges may unwind when price reverses or options expire.',
    ],
  },
  {
    num: '11',
    slug: 'positive-vs-negative-gamma',
    category: 'gamma',
    title: 'Positive vs. Negative Gamma',
    question: 'The difference between damping and amplifying moves',
    concept: 'A delta-hedged long-gamma position adjusts against price moves: it sells after rises and buys after falls. A delta-hedged short-gamma position does the opposite—it may buy into rallies and sell into declines.',
    formula: '+Γ dampens · −Γ amplifies',
    formulaNote: 'These are possible aggregate effects, not rules for every market move.',
    takeaway: 'Gamma changes how hedges react.',
    pick: 'Use +γ regimes for mean reversion and premium selling; use −γ regimes for breakout/trend structures with defined risk. Let the regime pick the strategy style, not the direction.',
    read: [
      'Positive gamma: countertrend hedging may absorb some price pressure.',
      'Negative gamma: pro-trend hedging may add to price pressure.',
    ],
    matters: [
      'Contextualize breakouts: short-gamma regimes can reinforce movement.',
      'Contextualize range trades: long gamma may reduce some volatility.',
      'Check other flows: news, liquidity and positioning can dominate hedging.',
    ],
  },
  {
    num: '12',
    slug: 'gamma-flip-levels',
    category: 'gamma',
    title: 'Gamma Flip Levels',
    question: 'Where modeled dealer gamma changes sign',
    concept: 'A gamma flip is the spot level at which a model estimates that aggregate dealer gamma crosses zero. It marks a possible transition between net long-gamma and net short-gamma hedging behavior.',
    formula: '$100,000 flip',
    formulaNote: 'The model crosses zero at $100K in this example. The level can change with inventory, IV or expiry.',
    takeaway: 'A regime boundary, not a wall.',
    pick: 'Above the flip, favor range/mean-reversion/premium-selling structures; below it, favor trend/breakout structures. Treat the flip as a regime switch, not a hard stop level.',
    read: [
      'Above the flip: in this model, net dealer gamma is positive.',
      'Below the flip: in this model, net dealer gamma is negative.',
    ],
    matters: [
      'Watch changes: a shift in hedge behavior may change market conditions.',
      'Check recalculations: flip values are model-dependent and dynamic.',
      'Avoid treating it as S/R: price can cross the level freely.',
    ],
  },
  {
    num: '13',
    slug: 'vanna',
    category: 'greeks',
    title: 'Vanna',
    question: 'How volatility can change delta and hedge demand',
    concept: 'Vanna measures how an option’s delta changes when implied volatility changes. Even if spot stands still, a change in IV can alter the hedge required for an options position.',
    formula: '0.35 → 0.20 delta',
    formulaNote: 'A hypothetical OTM call becomes less sensitive to spot as IV falls; spot and other inputs are held constant.',
    takeaway: 'IV moves can trigger hedge changes.',
    pick: 'Around vol events, prefer structures whose delta is less sensitive to IV shifts; spreads temper vanna and vega compared with single legs.',
    read: [
      'IV moves: changes to implied volatility can alter a position’s delta.',
      'Hedge moves: a delta-neutral book may require rebalancing.',
    ],
    matters: [
      'Watch volatility shocks: IV crush can affect hedge demand even at unchanged spot.',
      'Look at moneyness: vanna can be positive or negative.',
      'Check the book: aggregate flows depend on net signed exposure.',
    ],
  },
  {
    num: '14',
    slug: 'charm',
    category: 'greeks',
    title: 'Charm',
    question: 'How the passage of time can change delta',
    concept: 'Charm describes how an option’s delta changes as time passes, holding other inputs constant. A position that was delta-neutral yesterday may need a different hedge today—even with no price move.',
    formula: '0.30 → 0.08 delta',
    formulaNote: 'An OTM call’s delta declines toward zero as expiry approaches, assuming spot and IV stay fixed.',
    takeaway: 'Time can move the hedge.',
    pick: 'Near expiry, favor defined-risk spreads over single legs and avoid holding delta-sensitive OTM options into expiration unless you want charm drift.',
    read: [
      'OTM calls: delta tends toward zero as expiry approaches.',
      'ITM calls: delta tends toward one as expiry approaches.',
    ],
    matters: [
      'Watch expiry: time sensitivity can be material near expiration.',
      'Distinguish charm from theta: charm affects delta; theta affects option value.',
      'Check positioning: charm-driven hedge flows depend on the net portfolio.',
    ],
  },
  {
    num: '15',
    slug: 'theta-decay-acceleration',
    category: 'greeks',
    title: 'Theta Decay Acceleration',
    question: 'Why short-dated ATM options can lose value so quickly',
    concept: 'Theta measures how an option’s theoretical value changes as time passes, all else equal. For at-the-money options, daily time decay typically becomes steeper close to expiration.',
    formula: '30D → 7D → 0D',
    formulaNote: 'The illustrative time-value curve steepens near expiry. Far-OTM and deep-ITM options can behave differently.',
    takeaway: 'Time decay is not linear.',
    pick: 'If buying, choose enough DTE for your thesis (often 30–45 days or catalyst-matched) to avoid accelerated ATM theta. If selling short-dated, demand high IV rank and use defined risk.',
    read: [
      'More time remaining: daily decay is often slower for an ATM option.',
      'Near expiration: a single day can consume a larger share of remaining premium.',
    ],
    matters: [
      'Choose expiry deliberately: shorter-dated trades face compressed time windows.',
      'Balance gamma and theta: high ATM gamma often comes with high decay.',
      'Remember: premium also changes with price and implied volatility.',
    ],
  },
  {
    num: '16',
    slug: 'max-pain',
    category: 'greeks',
    title: 'Max Pain',
    question: 'The strike with the lowest aggregate intrinsic payout',
    concept: 'Max pain estimates the expiry settlement price that minimizes the total intrinsic payout across outstanding calls and puts. It is calculated from open interest at each strike for a specific expiration.',
    formula: '$100K strike',
    formulaNote: 'This hypothetical options chain has its lowest aggregate intrinsic payout if BTC settles at $100K.',
    takeaway: 'Expiry math, not a price target.',
    pick: 'For expiry-day or 0DTE trades, use max pain as a pinning reference: sell strikes between max pain and walls, but never assume price must settle there.',
    read: [
      'Calculate payouts: for each candidate settlement, sum intrinsic value across calls and puts weighted by OI.',
      'Find the minimum: the lowest total identifies the max-pain level.',
    ],
    matters: [
      'Monitor expiry context: large open positions can matter near settlement.',
      'Avoid causal claims: open interest does not reveal dealers’ net exposure.',
      'Not a magnet: there is no requirement for price to settle there.',
    ],
  },
  {
    num: '17',
    slug: 'put-call-ratio',
    category: 'skew',
    title: 'Put-Call Ratio',
    question: 'How much put activity is there relative to calls?',
    concept: 'The put-call ratio compares put activity with call activity using either volume or open interest. It is a broad positioning or activity indicator, not a direct measure of bullish versus bearish bets.',
    formula: '120K ÷ 80K = 1.50',
    formulaNote: 'A ratio above 1 means more put contracts traded than call contracts in the chosen measure.',
    takeaway: 'Activity is not intent.',
    pick: 'Use P/C as context, not a signal: high P/C with rich IV can favor put-selling/credit structures; low P/C with expensive calls warns against chasing long calls.',
    read: [
      'High ratio: put activity exceeds call activity.',
      'Low ratio: call activity exceeds put activity.',
    ],
    matters: [
      'Compare to history: typical ratios vary by asset, venue and product.',
      'Check the denominator: volume and open-interest ratios measure different things.',
      'Read with context: a put trade may hedge, close or open a position.',
    ],
  },
  {
    num: '18',
    slug: 'open-interest-concentration',
    category: 'skew',
    title: 'Open Interest Concentration',
    question: 'Where outstanding options contracts are clustered',
    concept: 'Open interest counts contracts that remain open, rather than the amount traded during a session. Concentration shows which strikes or expirations contain unusually large clusters of contracts.',
    formula: '$100K · 12K contracts',
    formulaNote: 'The $100K strike has more outstanding contracts than other strikes in this hypothetical expiry.',
    takeaway: 'Crowded strikes deserve context.',
    pick: 'Prefer liquid strikes near high-OI clusters for cleaner fills and to monitor pin/barrier behavior; avoid illiquid far strikes even when their IV looks attractive.',
    read: [
      'High OI: a large number of contracts remains open at that strike.',
      'Large expiry: a cluster can disappear or roll into later maturities.',
    ],
    matters: [
      'Map exposure: identify strikes worth monitoring around expiry.',
      'Distinguish OI from volume: new trading activity is not necessarily new exposure.',
      'No directional signal: each open contract has both a buyer and a seller.',
    ],
  },
  {
    num: '19',
    slug: 'call-put-walls',
    category: 'skew',
    title: 'Call Walls & Put Walls',
    question: 'Strikes where options exposure may be concentrated',
    concept: 'Call and put walls refer to prominent strikes identified from call-side and put-side options exposure. Providers often use gamma-weighted positioning, though some use open interest or other metrics.',
    formula: '$95K put · $105K call',
    formulaNote: 'These are the largest put-side and call-side exposures in the hypothetical chart, not guaranteed support or resistance.',
    takeaway: 'Potential levels, never barriers.',
    pick: 'For range trades, sell call spreads below the call wall and put spreads above the put wall. For breakouts, wait for price to clear the wall with confirmation before chasing.',
    read: [
      'Put wall: a strike with unusually large put-side exposure.',
      'Call wall: a strike with unusually large call-side exposure.',
    ],
    matters: [
      'Check methodology: definitions differ by analytics provider.',
      'Watch changes: new trades and expiries can shift wall levels.',
      'Combine with price: evaluate liquidity and actual market behavior.',
    ],
  },
  {
    num: '20',
    slug: 'gamma-scalping',
    category: 'greeks',
    title: 'Gamma Scalping',
    question: 'Harvesting movement through delta rebalancing',
    concept: 'A long-gamma trader may hedge delta by selling underlying after price rises and buying after price falls. The aim is to harvest realized movement while paying for the option’s time decay and trading costs.',
    formula: 'Hedge gains − option costs',
    formulaNote: 'Profit depends on hedge gains and changes in option value, less fees and slippage; it is not risk-free.',
    takeaway: 'Movement must pay for the premium.',
    pick: 'Only choose long-gamma scalping (e.g., ATM straddle/strangle) when you expect realized volatility to exceed implied and can rebalance efficiently; otherwise use spreads to cap theta.',
    read: [
      'Price rises: long gamma increases delta; sell underlying to rebalance.',
      'Price falls: long gamma decreases delta; buy underlying to rebalance.',
    ],
    matters: [
      'Watch realized volatility: the size and path of price movement matter.',
      'Account for theta: option decay can outweigh scalping gains.',
      'Include execution costs: frequent hedging adds fees, spreads and slippage.',
    ],
  },
];

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(v, digits = 1) {
  return Number.isFinite(v) ? v.toFixed(digits) : '—';
}

function fmtSigned(v, digits = 1) {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

function parseTermStructure(surface) {
  if (!surface || !Array.isArray(surface.expirations) || !Array.isArray(surface.rows)) return null;
  const ai = surface.atmStrikeIdx;
  const points = [];
  for (let i = 0; i < surface.expirations.length; i++) {
    const cell = surface.rows[i]?.[ai];
    if (cell && Number.isFinite(cell.ivPct)) {
      points.push({
        dteDays: surface.expirations[i].dteDays,
        label: surface.expirations[i].label,
        ivPct: cell.ivPct,
      });
    }
  }
  if (points.length < 2) return null;
  const front = points[0];
  const back = points.find((p) => p.dteDays >= 21) || points[points.length - 1];
  return { front, back, slopePts: back.ivPct - front.ivPct };
}

export function buildPickerPlaybook(opt, surface) {
  const available = Boolean(opt?.available);
  const surfaceRealized = Number.isFinite(surface?.realizedVolPct) ? surface.realizedVolPct : null;
  const atmIv = Number.isFinite(opt?.atmIvPct) ? opt.atmIvPct : null;
  const vrp = Number.isFinite(opt?.vrpPct)
    ? opt.vrpPct
    : atmIv != null && surfaceRealized != null
      ? atmIv - surfaceRealized
      : null;
  const sourceTag = surface ? (surface.isLive ? 'Live chain' : 'Model surface') : 'Chain standby';

  const cards = [];

  // 1. Premium bias (IV vs RV / VRP)
  if (available && vrp != null) {
    const sell = vrp > 5;
    const buy = vrp < -3;
    cards.push({
      label: 'Premium Bias',
      badge: `IV ${fmtNum(atmIv)}% · RV ${fmtNum(surfaceRealized ?? (atmIv - vrp))}%`,
      badgeTone: sell ? 'warn' : buy ? 'info' : 'neutral',
      tone: sell ? 'warm' : buy ? 'cool' : 'neutral',
      action: sell ? 'Favor selling premium' : buy ? 'Favor buying premium' : 'Balanced — use spreads',
      detail: sell
        ? `IV–RV spread is ${fmtSigned(vrp)} pts. Favor defined-risk credit spreads, covered calls or iron condors; avoid paying up for expensive single legs.`
        : buy
          ? `IV–RV spread is ${fmtSigned(vrp)} pts. Realized movement is outrunning implied: favor debit calls/puts or debit spreads.`
          : `IV–RV spread is ${fmtSigned(vrp)} pts. No clear premium edge: favor vertical spreads over naked legs and let skew/gamma pick direction.`,
      concepts: 'Concepts 04 · 06 · 08',
    });
  } else {
    cards.push({
      label: 'Premium Bias',
      badge: 'No live chain',
      badgeTone: 'neutral',
      tone: 'neutral',
      action: 'Compare IV with realized vol',
      detail: 'Start by checking whether implied volatility is above or below realized volatility. Positive VRP favors sellers; negative VRP favors buyers.',
      concepts: 'Concepts 04 · 06 · 08',
    });
  }

  // 2. Dealer gamma regime
  if (available && opt.gexRegime) {
    const regime = opt.gexRegime;
    const pin = regime === 'PINNING';
    const amp = regime === 'AMPLIFYING';
    cards.push({
      label: 'Dealer Gamma',
      badge: `${regime} · ${fmtSigned(opt.netGexM)}M`,
      badgeTone: pin ? 'up' : amp ? 'down' : 'neutral',
      tone: pin ? 'cool' : amp ? 'warm' : 'neutral',
      action: pin ? 'Range / mean-reversion' : amp ? 'Trend / breakout' : 'Spread-first',
      detail: pin
        ? 'Dealers are net long gamma: dips and rallies tend to be dampened. Favor iron condors, credit verticals and fading moves toward walls.'
        : amp
          ? 'Dealers are net short gamma: moves can accelerate. Favor directional debit spreads or defined-risk options and wider targets.'
          : 'Dealer gamma is balanced. Favor vertical spreads over single legs and wait for a wall break or gamma-flip shift to confirm direction.',
      concepts: 'Concepts 09 · 11 · 12',
    });
  } else {
    cards.push({
      label: 'Dealer Gamma',
      badge: 'No live chain',
      badgeTone: 'neutral',
      tone: 'neutral',
      action: 'Let gamma regime pick the style',
      detail: 'Positive GEX favors range/credit structures; negative GEX favors breakout/debit structures. Check the surface and dealer positioning before choosing a style.',
      concepts: 'Concepts 09 · 11 · 12',
    });
  }

  // 3. Skew / wing richness
  if (available && Number.isFinite(opt.skewPct)) {
    const skew = opt.skewPct;
    const putsRich = skew > 4;
    const callsRich = skew < -2;
    cards.push({
      label: 'Skew / Wing Pricing',
      badge: `Skew ${fmtSigned(skew)}%`,
      badgeTone: putsRich || callsRich ? 'info' : 'neutral',
      tone: putsRich ? 'cool' : callsRich ? 'warm' : 'neutral',
      action: putsRich ? 'Puts rich — sell downside risk' : callsRich ? 'Calls rich — sell upside risk' : 'Wings fairly balanced',
      detail: putsRich
        ? 'OTM puts carry richer IV than OTM calls. If not bearish, favor put credit spreads or call-side buys rather than buying expensive downside protection.'
        : callsRich
          ? 'OTM calls carry richer IV than OTM puts. If not bullish, favor call credit spreads or put-side buys rather than chasing expensive upside.'
          : 'Put and call wing IV are close. Pick direction from your forecast and use spreads to manage the cost of the wing you buy.',
      concepts: 'Concepts 05 · 17 · 19',
    });
  } else {
    cards.push({
      label: 'Skew / Wing Pricing',
      badge: 'Skew —',
      badgeTone: 'neutral',
      tone: 'neutral',
      action: 'Buy the cheaper wing, sell the richer wing',
      detail: 'Compare OTM put IV with OTM call IV. Skew tells you which side is paying more for insurance—use it to decide which wing to favor, not as a directional call.',
      concepts: 'Concepts 05 · 17 · 19',
    });
  }

  // 4. Expiry & theta / term structure
  const term = parseTermStructure(surface);
  if (term) {
    const inverted = term.slopePts < -4;
    const upward = term.slopePts > 2;
    cards.push({
      label: 'Expiry & Theta',
      badge: `Front ${fmtNum(term.front.ivPct)}% vs ${term.back.label} ${fmtNum(term.back.ivPct)}%`,
      badgeTone: inverted ? 'warn' : upward ? 'info' : 'neutral',
      tone: inverted ? 'warm' : upward ? 'cool' : 'neutral',
      action: inverted ? 'Front-end event premium' : upward ? 'Upward term curve' : 'Event-aware expiry',
      detail: inverted
        ? `Front-end IV is ${fmtNum(Math.abs(term.slopePts))} pts above later expiry. Avoid buying rich short-dated single legs: go longer expiry or sell short-dated premium with defined risk.`
        : upward
          ? `Longer-dated IV is ${fmtNum(term.slopePts)} pts higher. Match expiry to your catalyst and avoid overpaying for distant theta.`
          : 'Term structure is flat. Choose enough DTE that accelerated ATM theta near expiry does not eat your thesis; keep short-dated trades for quick, high-conviction moves.',
      concepts: 'Concepts 02 · 07 · 14 · 15',
    });
  } else {
    cards.push({
      label: 'Expiry & Theta',
      badge: 'Theta aware',
      badgeTone: 'neutral',
      tone: 'neutral',
      action: 'Pick expiry deliberately',
      detail: 'Short-dated ATM options decay faster into expiry. Match DTE to your catalyst, prefer 30–45D for slower theses, and use defined-risk spreads when selling near-term premium.',
      concepts: 'Concepts 02 · 07 · 14 · 15',
    });
  }

  // 5. Strikes & barriers
  if (available && Number.isFinite(opt.expectedMovePct)) {
    const walls = [];
    if (Number.isFinite(opt.putWall)) walls.push(`PW $${opt.putWall}`);
    if (Number.isFinite(opt.callWall)) walls.push(`CW $${opt.callWall}`);
    if (Number.isFinite(opt.maxPain)) walls.push(`MaxPain $${opt.maxPain}`);
    cards.push({
      label: 'Strike & Barriers',
      badge: `±${fmtNum(opt.expectedMovePct)}% EM`,
      badgeTone: 'info',
      tone: 'cool',
      action: 'Anchor strikes to the expected move',
      detail: `Expected move is ±$${fmtNum(opt.expectedMoveDollar, 2)} (±${fmtNum(opt.expectedMovePct)}%)${walls.length ? ` · ${walls.join(' · ')}` : ''}. Keep debit breakevens inside your expected range; sell short strikes outside ±1σ. Walls and max pain are potential pin/barrier zones, not guarantees.`,
      concepts: 'Concepts 01 · 16 · 18 · 19',
    });
  } else {
    cards.push({
      label: 'Strike & Barriers',
      badge: surface ? sourceTag : 'No chain',
      badgeTone: 'neutral',
      tone: 'neutral',
      action: 'Use expected move + walls',
      detail: 'Set debit breakevens inside the expected move, sell short strikes outside ±1σ for range trades, and monitor call/put walls and max pain as potential pin zones—not hard barriers.',
      concepts: 'Concepts 01 · 16 · 18 · 19',
    });
  }

  return {
    sourceTag,
    cards,
  };
}

export class OptionsFieldGuideView {
  constructor(playbookRoot, guideRoot) {
    this.playbookRoot = playbookRoot;
    this.guideRoot = guideRoot;
    this.activeCategory = 'all';
    this.lastPlaybookKey = '';
    this.renderStaticGuide();
    this.updatePlaybook(null, null);
  }

  renderStaticGuide() {
    if (!this.guideRoot) return;
    const filtersHtml = OPTIONS_GUIDE_CATEGORIES.map(
      (c) => `<button type="button" class="og-filter-btn${c.key === this.activeCategory ? ' active' : ''}" data-og-filter="${c.key}" aria-pressed="${c.key === this.activeCategory}">${escapeHtml(c.label)}</button>`
    ).join('');

    const cardsHtml = OPTIONS_FIELD_GUIDE.map((item) => {
      const readHtml = item.read.map((line) => `<li>${escapeHtml(line)}</li>`).join('');
      const mattersHtml = item.matters.map((line) => `<li>${escapeHtml(line)}</li>`).join('');
      const formulaHtml = item.formula
        ? `<div class="og-formula-box"><span class="og-mini-label">Formula / example</span><div class="og-formula">${escapeHtml(item.formula)}</div>${item.formulaNote ? `<p>${escapeHtml(item.formulaNote)}</p>` : ''}</div>`
        : '';
      return `
        <details class="og-card" data-og-category="${item.category}">
          <summary class="og-card-summary">
            <span class="og-num">${escapeHtml(item.num)}</span>
            <span class="og-summary-main">
              <span class="og-title">${escapeHtml(item.title)}</span>
              <span class="og-question">${escapeHtml(item.question)}</span>
              <span class="og-pick-preview"><span>Pick</span>${escapeHtml(item.pick)}</span>
            </span>
            <span class="og-takeaway">${escapeHtml(item.takeaway)}</span>
            <span class="og-chevron" aria-hidden="true"></span>
          </summary>
          <div class="og-card-body">
            <p class="og-concept">${escapeHtml(item.concept)}</p>
            <div class="og-pick-rule"><span class="og-mini-label">Picker rule</span><p>${escapeHtml(item.pick)}</p></div>
            ${formulaHtml}
            <div class="og-detail-grid">
              <div>
                <span class="og-mini-label">How to read it</span>
                <ul class="og-list">${readHtml}</ul>
              </div>
              <div>
                <span class="og-mini-label">Why it matters</span>
                <ul class="og-list">${mattersHtml}</ul>
              </div>
            </div>
          </div>
        </details>`;
    }).join('');

    this.guideRoot.innerHTML = `
      <div class="og-guide-toolbar">
        <div class="og-filter-row" role="group" aria-label="Filter options field guide concepts">${filtersHtml}</div>
        <span class="og-count" id="ogVisibleCount">20 of 20 concepts</span>
      </div>
      <div class="og-card-grid" id="ogCardGrid">${cardsHtml}</div>
      <p class="og-source-note">Adapted from <a href="https://x.com/mystcapital/status/2138235305404883102" target="_blank" rel="noopener noreferrer">@mystcapital’s 20-page Options Field Guide</a>. Educational reference only—not financial advice.</p>
    `;

    this.guideRoot.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-og-filter]');
      if (!btn) return;
      this.setFilter(btn.dataset.ogFilter);
    });
  }

  setFilter(categoryKey) {
    this.activeCategory = categoryKey;
    if (!this.guideRoot) return;
    const cards = [...this.guideRoot.querySelectorAll('.og-card')];
    let visible = 0;
    for (const card of cards) {
      const show = categoryKey === 'all' || card.dataset.ogCategory === categoryKey;
      card.hidden = !show;
      if (show) visible += 1;
    }
    for (const btn of this.guideRoot.querySelectorAll('[data-og-filter]')) {
      const active = btn.dataset.ogFilter === categoryKey;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    const countEl = this.guideRoot.querySelector('#ogVisibleCount');
    if (countEl) countEl.textContent = `${visible} of ${cards.length} concepts`;
  }

  updatePlaybook(opt, surface) {
    if (!this.playbookRoot) return;
    const playbook = buildPickerPlaybook(opt, surface);
    const key = JSON.stringify(playbook);
    if (key === this.lastPlaybookKey) return;
    this.lastPlaybookKey = key;

    const cardsHtml = playbook.cards
      .map(
        (c) => `
        <article class="og-pick-card" data-tone="${escapeHtml(c.tone)}">
          <div class="og-pick-head">
            <span class="og-pick-label">${escapeHtml(c.label)}</span>
            <span class="badge ${escapeHtml(c.badgeTone)}">${escapeHtml(c.badge)}</span>
          </div>
          <div class="og-pick-action">${escapeHtml(c.action)}</div>
          <p class="og-pick-detail">${escapeHtml(c.detail)}</p>
          <span class="og-pick-concept">${escapeHtml(c.concepts)}</span>
        </article>`
      )
      .join('');

    this.playbookRoot.innerHTML = `
      <div class="og-playbook-head">
        <div>
          <h4>Live Picker Playbook</h4>
          <p>Rules of thumb generated from the active chain—choose expiry, strike and long vs. short premium, then verify on the surface above.</p>
        </div>
        <span class="badge ${surface?.isLive ? 'up' : 'neutral'}">${escapeHtml(playbook.sourceTag)}</span>
      </div>
      <div class="og-playbook-grid">${cardsHtml}</div>
    `;
  }
}
