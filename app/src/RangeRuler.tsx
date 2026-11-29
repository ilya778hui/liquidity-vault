// Главный визуальный элемент: шкала цены пула, где стоит цена сейчас и где диапазон позиций vault.
import type { LpView } from "./chain";

type Props = {
  price: number;
  lps: LpView[];
  sym0: string;
  sym1: string;
};

export function RangeRuler({ price, lps, sym0, sym1 }: Props) {
  // окно шкалы: ±4% от цены, но так, чтобы влезли все позиции
  let lo = price * 0.96;
  let hi = price * 1.04;
  for (const lp of lps) {
    lo = Math.min(lo, lp.priceLower * 0.995);
    hi = Math.max(hi, lp.priceUpper * 1.005);
  }
  const x = (p: number) => ((p - lo) / (hi - lo)) * 1000;
  const ticks = Array.from({ length: 41 }, (_, i) => lo + ((hi - lo) * i) / 40);

  return (
    <figure className="ruler" aria-label={`Цена ${sym0} в ${sym1}: ${price.toFixed(4)}`}>
      <div className="ruler-track">
        {lps.map((lp) => (
          <span
            key={lp.address.toBase58()}
            className={lp.inRange ? "band in" : "band out"}
            style={{ left: `${x(lp.priceLower) / 10}%`, width: `max(8px, ${(x(lp.priceUpper) - x(lp.priceLower)) / 10}%)` }}
          />
        ))}
        <svg viewBox="0 0 1000 20" preserveAspectRatio="none" aria-hidden>
          {ticks.map((t, i) => (
            <line
              key={i}
              className={i % 5 === 0 ? "tick major" : "tick"}
              x1={x(t)}
              x2={x(t)}
              y1={i % 5 === 0 ? 2 : 8}
              y2={20}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        <span className="needle" style={{ left: `${x(price) / 10}%` }} />
      </div>
      <div className="ruler-scale">
        {ticks
          .filter((_, i) => i % 10 === 0)
          .map((t) => (
            <span key={t} style={{ left: `${x(t) / 10}%` }}>
              {t.toFixed(3).replace(".", ",")}
            </span>
          ))}
      </div>
    </figure>
  );
}
