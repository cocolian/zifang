import AppKit
import Foundation
let output = CommandLine.arguments[1]
try FileManager.default.createDirectory(atPath: output, withIntermediateDirectories: true)
for (name, pixels) in [("icon_16x16",16),("icon_16x16@2x",32),("icon_32x32",32),("icon_32x32@2x",64),("icon_128x128",128),("icon_128x128@2x",256),("icon_256x256",256),("icon_256x256@2x",512),("icon_512x512",512),("icon_512x512@2x",1024)] {
 let n = CGFloat(pixels)
 let bitmap = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:pixels,pixelsHigh:pixels,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
 NSGraphicsContext.saveGraphicsState()
 NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep:bitmap)
 NSColor(calibratedRed:0.13,green:0.29,blue:0.24,alpha:1).setFill()
 NSBezierPath(roundedRect:NSRect(x:n*0.06,y:n*0.06,width:n*0.88,height:n*0.88),xRadius:n*0.20,yRadius:n*0.20).fill()
 let attributes:[NSAttributedString.Key:Any] = [.font:NSFont(name:"PingFangSC-Medium",size:n*0.60) ?? NSFont.systemFont(ofSize:n*0.60),.foregroundColor:NSColor(calibratedWhite:0.97,alpha:1)]
 let text="子" as NSString
 let size=text.size(withAttributes:attributes)
 text.draw(at:NSPoint(x:(n-size.width)/2,y:(n-size.height)/2),withAttributes:attributes)
 NSGraphicsContext.restoreGraphicsState()
 try bitmap.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:output+"/"+name+".png"))
}
