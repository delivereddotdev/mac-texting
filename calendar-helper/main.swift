import EventKit
import Foundation

let lessonCalendarName = "Lessons"
let lessonCalendarSource = "iCloud"
let ourEventMarker = "mac-texting://lesson"
let disclaimedMarker = "TEXTING_CALENDAR_DISCLAIMED"

@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attrs: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

func execAsOwnResponsibleProcess() -> Never {
    var attrs: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attrs)
    posix_spawnattr_setflags(&attrs, Int16(POSIX_SPAWN_SETEXEC))
    _ = responsibility_spawnattrs_setdisclaim(&attrs, 1)
    setenv(disclaimedMarker, "1", 1)
    let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    let rc = posix_spawn(nil, Bundle.main.executablePath!, nil, &attrs, argv, environ)
    FileHandle.standardError.write("exec failed \(rc)\n".data(using: .utf8)!)
    exit(70)
}

struct Failure: Error { let code: String }

let iso: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
}()

func date(_ body: [String: Any], _ key: String) throws -> Date {
    guard let s = body[key] as? String, let d = iso.date(from: s) else { throw Failure(code: "bad_input:\(key)") }
    return d
}

func accessName(_ s: EKAuthorizationStatus) -> String {
    switch s {
    case .notDetermined: return "not_determined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .fullAccess: return "full_access"
    case .writeOnly: return "write_only"
    @unknown default: return "unknown"
    }
}

func availabilityName(_ a: EKEventAvailability) -> String {
    switch a {
    case .busy: return "busy"
    case .free: return "free"
    case .tentative: return "tentative"
    case .unavailable: return "unavailable"
    case .notSupported: return "not_supported"
    @unknown default: return "unknown"
    }
}

func isLessonCalendar(_ c: EKCalendar) -> Bool {
    c.title == lessonCalendarName && c.source.title == lessonCalendarSource
}

func isOurs(_ e: EKEvent) -> Bool {
    isLessonCalendar(e.calendar) && e.url?.absoluteString == ourEventMarker
}

func shape(_ e: EKEvent) -> [String: Any] {
    let ours = isOurs(e)
    var out: [String: Any] = [
        "id": e.eventIdentifier ?? "",
        "externalId": e.calendarItemExternalIdentifier ?? "",
        "calendar": e.calendar.title,
        "start": iso.string(from: e.startDate),
        "end": iso.string(from: e.endDate),
        "allDay": e.isAllDay,
        "availability": availabilityName(e.availability),
        "recurring": e.hasRecurrenceRules,
        "occurrenceStart": iso.string(from: e.occurrenceDate ?? e.startDate),
        "ours": ours,
    ]
    if ours {
        out["title"] = e.title ?? ""
        out["notes"] = e.notes ?? ""
    }
    return out
}

func lessonCalendar(_ store: EKEventStore) throws -> EKCalendar {
    let matches = store.calendars(for: .event).filter(isLessonCalendar)
    guard matches.count == 1, let cal = matches.first else {
        throw Failure(code: matches.isEmpty ? "calendar_missing" : "calendar_ambiguous")
    }
    guard cal.allowsContentModifications else { throw Failure(code: "calendar_read_only") }
    return cal
}

func ownEvent(_ store: EKEventStore, _ body: [String: Any]) throws -> EKEvent {
    guard let id = body["id"] as? String, !id.isEmpty else { throw Failure(code: "bad_input:id") }
    guard let e = store.event(withIdentifier: id) else { throw Failure(code: "not_found") }
    guard isOurs(e) else { throw Failure(code: "not_ours") }
    return e
}

func requireAccess() throws {
    let s = EKEventStore.authorizationStatus(for: .event)
    guard s == .fullAccess else { throw Failure(code: "access_\(accessName(s))") }
}

func run(_ store: EKEventStore, _ body: [String: Any]) async throws -> [String: Any] {
    let op = body["op"] as? String ?? ""
    switch op {
    case "status":
        return ["access": accessName(EKEventStore.authorizationStatus(for: .event))]
    case "authorize":
        let granted = try await store.requestFullAccessToEvents()
        return ["granted": granted, "access": accessName(EKEventStore.authorizationStatus(for: .event))]
    case "calendars":
        try requireAccess()
        return ["calendars": store.calendars(for: .event).map {
            ["name": $0.title, "source": $0.source.title, "sourceType": $0.source.sourceType.rawValue, "writable": $0.allowsContentModifications]
        }]
    case "list":
        try requireAccess()
        let from = try date(body, "from"), to = try date(body, "to")
        guard to > from else { throw Failure(code: "bad_input:range") }
        let events = store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: nil))
            .sorted { $0.startDate < $1.startDate }
        return ["events": events.map(shape)]
    case "create":
        try requireAccess()
        let e = EKEvent(eventStore: store)
        e.calendar = try lessonCalendar(store)
        guard let title = body["title"] as? String, !title.isEmpty else { throw Failure(code: "bad_input:title") }
        e.title = title
        e.startDate = try date(body, "start")
        e.endDate = try date(body, "end")
        e.notes = body["notes"] as? String
        e.url = URL(string: ourEventMarker)
        try store.save(e, span: .thisEvent, commit: true)
        return ["event": shape(e)]
    case "update":
        try requireAccess()
        let e = try ownEvent(store, body)
        if let t = body["title"] as? String { e.title = t }
        if body["start"] != nil { e.startDate = try date(body, "start") }
        if body["end"] != nil { e.endDate = try date(body, "end") }
        if let n = body["notes"] as? String { e.notes = n }
        try store.save(e, span: .thisEvent, commit: true)
        return ["event": shape(e)]
    case "delete":
        try requireAccess()
        let e = try ownEvent(store, body)
        try store.remove(e, span: .thisEvent, commit: true)
        return ["deleted": body["id"] as? String ?? ""]
    default:
        throw Failure(code: "bad_input:op")
    }
}

func emit(_ obj: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    try? FileHandle.standardOutput.write(contentsOf: data + "\n".data(using: .utf8)!)
}

if ProcessInfo.processInfo.environment[disclaimedMarker] == nil {
    execAsOwnResponsibleProcess()
}

signal(SIGPIPE, SIG_IGN)
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let body = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] else {
    emit(["ok": false, "error": "bad_input:json"])
    exit(2)
}
let store = EKEventStore()
do {
    var result = try await run(store, body)
    result["ok"] = true
    emit(result)
} catch let f as Failure {
    emit(["ok": false, "error": f.code])
    exit(1)
} catch {
    emit(["ok": false, "error": "eventkit", "detail": "\((error as NSError).domain):\((error as NSError).code)"])
    exit(1)
}
