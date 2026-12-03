// rocketwright-macos-apps: the two things Rocketwright asks of macOS, and nothing else.
//
//   activate <pid>        bring the app running as <pid> to the front (two instances of one browser share
//                         an app id, so only the process tells them apart); prints ok | gone | refused
//   quit <bundle-id>      quit an app gracefully, only an id listed in quittable; prints ok | none
//   instance <app> <dir>  the process of the app named <app> ("Brave Browser") that runs the data folder <dir>,
//                         read from each instance's --user-data-dir; <dir> "-" is the app's default folder (an
//                         instance started without that flag); prints the process id | none. Reads no file, so
//                         it works where a sandbox hides the browser's folder (and its SingletonLock)
//
// No script, no other command: a sandbox can allow this program without allowing osascript, which runs
// any script. Needs no Accessibility permission.
import AppKit

let quittable: Set<String> = ["com.google.chrome.for.testing"]

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data((message + "\n").utf8))
  exit(2)
}

let args = CommandLine.arguments
let usage = "usage: rocketwright-macos-apps activate <pid> | quit <bundle-id> | instance <app> <data-dir|->"

/** The arguments a process was started with (sysctl KERN_PROCARGS2), or nil when macOS does not tell. */
func arguments(of pid: pid_t) -> [String]? {
  var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
  var buffer = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0 else { return nil }
  let argc = buffer.withUnsafeBytes { Int($0.load(as: Int32.self)) }
  // argc, the executable path, padding zeros, then argc zero-terminated arguments.
  var i = MemoryLayout<Int32>.size
  while i < size && buffer[i] != 0 { i += 1 }
  while i < size && buffer[i] == 0 { i += 1 }
  var out: [String] = []
  while out.count < argc && i < size {
    let start = i
    while i < size && buffer[i] != 0 { i += 1 }
    out.append(String(decoding: buffer[start..<i], as: UTF8.self))
    i += 1
  }
  return out
}

/** The --user-data-dir an instance was given, "-" without one, nil when its arguments cannot be read. */
func dataDir(of pid: pid_t) -> String? {
  guard let argv = arguments(of: pid) else { return nil }
  for (n, a) in argv.enumerated() {
    if a.hasPrefix("--user-data-dir=") { return String(a.dropFirst("--user-data-dir=".count)) }
    if a == "--user-data-dir", n + 1 < argv.count { return argv[n + 1] }
  }
  return "-"
}

func sameFolder(_ a: String, _ b: String) -> Bool {
  a == "-" || b == "-" ? a == b : URL(fileURLWithPath: a).standardizedFileURL.path == URL(fileURLWithPath: b).standardizedFileURL.path
}

if args.count == 4 && args[1] == "instance" {
  let name = args[2], folder = args[3]
  guard !name.isEmpty, !folder.isEmpty else { fail("instance needs an app name and a data folder") }
  let match = NSWorkspace.shared.runningApplications.first { app in
    guard app.bundleURL?.deletingPathExtension().lastPathComponent == name || app.localizedName == name,
          let dir = dataDir(of: app.processIdentifier) else { return false }
    return sameFolder(dir, folder)
  }
  print(match.map { String($0.processIdentifier) } ?? "none")
  exit(0)
}
guard args.count == 3 else { fail(usage) }

switch args[1] {
case "activate":
  guard let pid = Int32(args[2]), pid > 0 else { fail("activate needs a process id") }
  guard let app = NSRunningApplication(processIdentifier: pid) else {
    print("gone")
    exit(0)
  }
  print(app.activate(options: [.activateAllWindows]) ? "ok" : "refused")
case "quit":
  let id = args[2]
  guard quittable.contains(id) else { fail("quit is limited to: \(quittable.sorted().joined(separator: ", "))") }
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: id)
  apps.forEach { _ = $0.terminate() }
  print(apps.isEmpty ? "none" : "ok")
default:
  fail("unknown command \(args[1])")
}
