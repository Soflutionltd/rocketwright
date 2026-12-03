// rocketwright-macos-apps: the two things Rocketwright asks of macOS, and nothing else.
//
//   activate <pid>        bring the app running as <pid> to the front (two instances of one browser share
//                         an app id, so only the process tells them apart); prints ok | gone | refused
//   quit <bundle-id>      quit an app gracefully, only an id listed in quittable; prints ok | none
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
guard args.count == 3 else { fail("usage: rocketwright-macos-apps activate <pid> | quit <bundle-id>") }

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
