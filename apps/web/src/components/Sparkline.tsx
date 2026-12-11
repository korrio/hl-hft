export function Sparkline({ values, width = 104, height = 26 }: { values: number[]; width?: number; height?: number }) {
  if (!values || values.length < 2) {
    return <span style={{ color: "var(--dim)", fontSize: 11 }}>warming...</span>;
  }
  const min = Math.min(...values, -1);
  const max = Math.max(...values, 1);
  const span = Math.max(0.1, max - min);
  const zeroY = height - ((0 - min) / span) * (height - 4) - 2;

  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * width;
      const y = height - ((v - min) / span) * (height - 4) - 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const last = values[values.length - 1];
  const stroke = last >= 0 ? "#34d399" : "#fb7185";

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ display: "block" }}>
      <line x1={0} y1={zeroY} x2={width} y2={zeroY} stroke="#334155" strokeDasharray="2 2" strokeWidth={1} />
      <polyline fill="none" stroke={stroke} strokeWidth={1.6} points={pts} />
    </svg>
  );
}
