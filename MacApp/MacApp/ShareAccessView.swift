import SwiftUI

struct ShareAccessView: View {
    let project: RemoteProject
    let currentUserId: UUID
    var ownerEmail: String? = nil
    var onAccessChange: (ProjectAccess.ShareState) -> Void
    var onClose: () -> Void

    @State private var email = ""
    @State private var access: [String]
    @State private var emailById: [UUID: String] = [:]
    @State private var suggestions: [ProjectAccess.UserEmailRow] = []
    @State private var busy = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?
    @State private var searchTask: Task<Void, Never>?

    private var memberIds: [UUID] {
        access.compactMap { UUID(uuidString: $0) }
    }

    private var pendingEmails: [String] {
        access.filter { ProjectAccess.isPendingAccessEntry($0) }
    }

    init(
        project: RemoteProject,
        currentUserId: UUID,
        ownerEmail: String? = nil,
        onAccessChange: @escaping (ProjectAccess.ShareState) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.project = project
        self.currentUserId = currentUserId
        self.ownerEmail = ownerEmail
        self.onAccessChange = onAccessChange
        self.onClose = onClose
        _access = State(initialValue: project.access)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Share access")
                    .font(.headline)
                Spacer()
                Button("Done") { onClose() }
                    .keyboardShortcut(.cancelAction)
            }

            Text("Give access by email. If they do not have an account yet, they get download links and will see the project after signing up.")
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            TextField("Start typing a name or email", text: $email)
                .textFieldStyle(.roundedBorder)
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.emailAddress)
                #endif
                .disabled(busy)
                .onSubmit { Task { await grant() } }
                .onChange(of: email) { _, newValue in
                    scheduleSearch(newValue)
                }

            if !suggestions.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(suggestions, id: \.userId) { row in
                        Button {
                            email = row.email
                            suggestions = []
                            Task { await grant(overrideEmail: row.email) }
                        } label: {
                            Text(row.email)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.vertical, 8)
                                .padding(.horizontal, 10)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 8))
            }

            Button {
                Task { await grant() }
            } label: {
                Text(busy ? "Working…" : "Give access")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(busy || email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            if let errorMessage {
                Text(errorMessage)
                    .font(.system(size: 12))
                    .foregroundStyle(.red)
            }
            if let statusMessage {
                Text(statusMessage)
                    .font(.system(size: 12))
                    .foregroundStyle(.green)
            }

            Text("People with access")
                .font(.system(size: 13, weight: .medium))

            if memberIds.isEmpty && pendingEmails.isEmpty {
                Text("No one else has access yet.")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            } else {
                List {
                    ForEach(memberIds, id: \.self) { userId in
                        HStack {
                            Text(emailById[userId] ?? "Loading…")
                                .foregroundStyle(emailById[userId] == nil ? .secondary : .primary)
                                .lineLimit(1)
                            Spacer()
                            Button("Remove", role: .destructive) {
                                Task { await revoke(userId) }
                            }
                            .disabled(busy)
                        }
                    }
                    ForEach(pendingEmails, id: \.self) { pendingEmail in
                        HStack {
                            Text("\(pendingEmail) (Pending)")
                                .lineLimit(1)
                            Spacer()
                            Button("Remove", role: .destructive) {
                                Task { await revokePending(pendingEmail) }
                            }
                            .disabled(busy)
                        }
                    }
                }
                .frame(minHeight: 120, maxHeight: 220)
            }
        }
        .padding(24)
        .frame(width: 420)
        .task(id: memberIds.map(\.uuidString).joined(separator: "|")) {
            await loadEmails()
        }
    }

    private func scheduleSearch(_ query: String) {
        searchTask?.cancel()
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 200_000_000)
            guard !Task.isCancelled else { return }
            await runSearch(query)
        }
    }

    private func runSearch(_ query: String) async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else {
            suggestions = []
            return
        }

        do {
            let rows = try await ProjectAccess.searchUsersByEmail(trimmed)
            let blocked = Set(memberIds + [currentUserId, project.userId])
            suggestions = rows.filter { !blocked.contains($0.userId) }
        } catch {
            suggestions = []
        }
    }

    private func loadEmails() async {
        do {
            emailById = try await ProjectAccess.lookupUserEmails(memberIds)
        } catch {}
    }

    private func currentProject() -> RemoteProject {
        project.withAccess(access)
    }

    private func apply(_ next: ProjectAccess.ShareState) {
        access = next.access
        onAccessChange(next)
    }

    private func grant(overrideEmail: String? = nil) async {
        let trimmed = (overrideEmail ?? email)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !trimmed.isEmpty else {
            errorMessage = "Enter an email address."
            return
        }
        guard ProjectAccess.isValidShareEmail(trimmed) else {
            errorMessage = "Enter a valid email address."
            return
        }
        if let ownerEmail,
           trimmed == ownerEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            errorMessage = "You can't share a project with yourself."
            return
        }

        busy = true
        errorMessage = nil
        statusMessage = nil
        suggestions = []
        defer { busy = false }

        do {
            if let targetId = try await ProjectAccess.lookupUserIdByEmail(trimmed) {
                if targetId == currentUserId || targetId == project.userId {
                    errorMessage = "You can't share a project with its owner."
                    return
                }
                if memberIds.contains(targetId) {
                    errorMessage = "That user already has access."
                    return
                }

                let next = try await ProjectAccess.grant(
                    project: currentProject(),
                    targetUserId: targetId,
                    invitedEmail: trimmed
                )
                apply(next)
                emailById[targetId] = trimmed
                email = ""

                var emailNote = "Invite email sent."
                do {
                    try await ProjectAccess.notifyShareEmail(
                        toEmail: trimmed,
                        projectName: project.name,
                        projectId: project.id,
                        ownerEmail: ownerEmail,
                        isNewUser: false
                    )
                } catch {
                    emailNote = "Access granted, but the invite email could not be sent."
                }

                statusMessage = "Access granted to \(trimmed). They will see this project in their account. \(emailNote)"
                return
            }

            if pendingEmails.contains(trimmed) {
                errorMessage = "That email is already invited."
                return
            }

            let next = try await ProjectAccess.grantPending(
                project: currentProject(),
                email: trimmed
            )
            apply(next)
            email = ""

            var emailNote = "Invite email sent with app download links."
            do {
                try await ProjectAccess.notifyShareEmail(
                    toEmail: trimmed,
                    projectName: project.name,
                    projectId: project.id,
                    ownerEmail: ownerEmail,
                    isNewUser: true
                )
            } catch {
                emailNote = "Invite saved, but the email could not be sent."
            }

            statusMessage = "Invite sent to \(trimmed). When they create a Vroomk account with this email, the project will appear in their dashboard. \(emailNote)"
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revoke(_ userId: UUID) async {
        busy = true
        errorMessage = nil
        statusMessage = nil
        defer { busy = false }

        do {
            let next = try await ProjectAccess.revoke(
                project: currentProject(),
                targetUserId: userId
            )
            apply(next)
            statusMessage = "Access removed."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revokePending(_ pendingEmail: String) async {
        busy = true
        errorMessage = nil
        statusMessage = nil
        defer { busy = false }

        do {
            let next = try await ProjectAccess.revokePending(
                project: currentProject(),
                email: pendingEmail
            )
            apply(next)
            statusMessage = "Invite removed."
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
