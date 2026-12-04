import AppKit
import CoreGraphics
import Foundation

struct Request: Decodable {
    let action: String
    let display: UInt32?
    let width: Double?
    let height: Double?
    let foreground: Int32?
    let x: Int?
    let y: Int?
    let button: String?
    let count: Int?
    let dx: Int32?
    let dy: Int32?
    let text: String?
    let key: String?
    let modifiers: [String]?
}

struct InputError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

let keys: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, "o": 31,
    "u": 32, "i": 34, "p": 35, "enter": 36, "l": 37, "j": 38, "k": 40, "n": 45,
    "m": 46, "tab": 48, "space": 49, "backspace": 51, "escape": 53,
    "home": 115, "pageup": 116, "delete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
]
let modifierFlags: [String: CGEventFlags] = [
    "command": .maskCommand, "option": .maskAlternate, "shift": .maskShift, "control": .maskControl,
]

func foregroundPID() -> Int32 { NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0 }

func send(_ event: CGEvent?) throws {
    guard let event else { throw InputError("无法创建系统输入事件") }
    event.post(tap: .cghidEventTap)
}

func location(_ request: Request, in bounds: CGRect) throws -> CGPoint {
    guard let x = request.x, let y = request.y,
          (0...1000).contains(x), (0...1000).contains(y) else {
        throw InputError("主屏幕坐标须为 0 至 1000 的整数")
    }
    return CGPoint(
        x: bounds.minX + CGFloat(x) / 1000 * max(bounds.width - 1, 0),
        y: bounds.minY + CGFloat(y) / 1000 * max(bounds.height - 1, 0)
    )
}

func click(_ request: Request, in bounds: CGRect) throws {
    let point = try location(request, in: bounds)
    guard let button = request.button, button == "left" || button == "right",
          let count = request.count, (1...2).contains(count) else {
        throw InputError("鼠标按钮或次数无效")
    }
    let mouse: CGMouseButton = button == "left" ? .left : .right
    let down: CGEventType = mouse == .left ? .leftMouseDown : .rightMouseDown
    let up: CGEventType = mouse == .left ? .leftMouseUp : .rightMouseUp
    for index in 1...count {
        guard let press = CGEvent(mouseEventSource: nil, mouseType: down, mouseCursorPosition: point, mouseButton: mouse),
              let release = CGEvent(mouseEventSource: nil, mouseType: up, mouseCursorPosition: point, mouseButton: mouse)
        else { throw InputError("无法创建点击事件") }
        for event in [press, release] {
            event.setIntegerValueField(.mouseEventClickState, value: Int64(index))
            event.post(tap: .cghidEventTap)
        }
        if index < count { usleep(65_000) }
    }
}

func postKeys(_ down: CGEvent, _ up: CGEvent, to request: Request) throws {
    guard let target = request.foreground, target == foregroundPID() else {
        throw InputError("焦点窗口已变化，请重新截图")
    }
    // Deliver each key pair to the active login session.
    down.post(tap: .cgSessionEventTap)
    usleep(10_000)
    up.post(tap: .cgSessionEventTap)
    usleep(10_000)
}

func pressKey(_ request: Request) throws {
    guard let name = request.key, let code = keys[name], let modifiers = request.modifiers,
          modifiers.count <= 4 else { throw InputError("按键无效") }
    var flags: CGEventFlags = []
    for modifier in modifiers {
        guard let flag = modifierFlags[modifier] else { throw InputError("修饰键无效") }
        flags.insert(flag)
    }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    else { throw InputError("无法创建键盘事件") }
    down.flags = flags
    up.flags = flags
    try postKeys(down, up, to: request)
}

func typeText(_ request: Request) throws {
    guard let text = request.text, !text.isEmpty, text.utf16.count <= 1000,
          !text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
        throw InputError("输入须为 1 至 1000 字符的普通文本，换行或 Tab 请使用按键工具")
    }
    // Keep UTF-16 surrogate pairs together and send short Unicode event payloads.
    var chunks: [[UniChar]] = []
    var buffer: [UniChar] = []
    for scalar in text.unicodeScalars {
        let units = Array(String(scalar).utf16)
        if buffer.count + units.count > 16 {
            chunks.append(buffer)
            buffer = []
        }
        buffer.append(contentsOf: units)
    }
    if !buffer.isEmpty { chunks.append(buffer) }
    for units in chunks {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        else { throw InputError("无法创建键盘事件") }
        units.withUnsafeBufferPointer { values in
            down.keyboardSetUnicodeString(stringLength: values.count, unicodeString: values.baseAddress)
            up.keyboardSetUnicodeString(stringLength: values.count, unicodeString: values.baseAddress)
        }
        try postKeys(down, up, to: request)
    }
}

func scroll(_ request: Request, in bounds: CGRect) throws {
    let point = try location(request, in: bounds)
    guard let dx = request.dx, let dy = request.dy,
          (-6...6).contains(dx), (-6...6).contains(dy), dx != 0 || dy != 0,
          let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
    else { throw InputError("滚动量须为 -6 至 6 行") }
    try send(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
    event.location = point
    event.post(tap: .cghidEventTap)
}

do {
    let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let main = CGMainDisplayID()
    let bounds = CGDisplayBounds(main)
    if request.action == "status" {
        let state: [String: Any] = [
            "display": main, "width": bounds.width, "height": bounds.height,
            "foreground": foregroundPID(), "allowed": CGPreflightPostEventAccess(),
        ]
        let data = try JSONSerialization.data(withJSONObject: state)
        FileHandle.standardOutput.write(data)
    } else {
        guard CGPreflightPostEventAccess() else { throw InputError("请在系统设置中允许子房的辅助功能权限") }
        guard request.display == main, request.width == bounds.width, request.height == bounds.height,
              request.foreground != 0, request.foreground == foregroundPID() else {
            throw InputError("主屏幕或焦点窗口已变化，请重新截图")
        }
        switch request.action {
        case "click": try click(request, in: bounds)
        case "key": try pressKey(request)
        case "type": try typeText(request)
        case "scroll": try scroll(request, in: bounds)
        default: throw InputError("未知的系统输入操作")
        }
    }
} catch {
    FileHandle.standardError.write(Data(error.localizedDescription.utf8))
    exit(1)
}
