import AppKit

for size in [48, 96, 128, 256, 512, 1024] {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let scale = CGFloat(size) / 64
    NSGraphicsContext.current!.cgContext.scaleBy(x: scale, y: scale)
    NSColor(srgbRed: 0.05, green: 0.18, blue: 0.34, alpha: 1).setFill()
    NSBezierPath(roundedRect: NSRect(x: 1, y: 1, width: 62, height: 62), xRadius: 15, yRadius: 15).fill()
    NSColor.white.setStroke()
    let frame = NSBezierPath(roundedRect: NSRect(x: 10, y: 14, width: 44, height: 36), xRadius: 6, yRadius: 6)
    frame.lineWidth = 3
    frame.move(to: NSPoint(x: 10, y: 41))
    frame.line(to: NSPoint(x: 54, y: 41))
    frame.stroke()
    NSColor(srgbRed: 0.3, green: 0.95, blue: 0.74, alpha: 1).setStroke()
    let tick = NSBezierPath()
    tick.lineWidth = 4
    tick.lineCapStyle = .round
    tick.lineJoinStyle = .round
    tick.move(to: NSPoint(x: 23, y: 28))
    tick.line(to: NSPoint(x: 30, y: 22))
    tick.line(to: NSPoint(x: 41, y: 34))
    tick.stroke()
    NSGraphicsContext.current = nil
    try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "extension/icons/\(size).png"))
}
