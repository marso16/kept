import qrcode from "qrcode-generator";
import { useMemo } from "react";

/** A QR code as an SVG, drawn in the page's ink on the card colour. */
export function QrCode({ text, size = 200 }: { text: string; size?: number }) {
  const { count, path } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let path = "";
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) if (qr.isDark(r, c)) path += `M${c + 4} ${r + 4}h1v1h-1z`;
    }
    return { count, path };
  }, [text]);
  // A quiet margin of 4 modules all round, as scanners expect.
  const side = count + 8;
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${side} ${side}`} role="img" aria-label="QR code">
      <rect width={side} height={side} rx="3" className="qr-back" />
      <path d={path} className="qr-dots" shapeRendering="crispEdges" />
    </svg>
  );
}
