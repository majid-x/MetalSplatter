import Foundation
import Supabase

enum ProjectAccess {
    private static var client: SupabaseClient { SupabaseConfig.client }

    struct ShareState {
        let access: [String]
    }

    static func normalizeAccessEntries(_ entries: [String]) -> [String] {
        Array(Set(entries.map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }.filter { !$0.isEmpty }))
    }

    static func isPendingAccessEntry(_ value: String) -> Bool {
        value.contains("@")
    }

    static func isValidShareEmail(_ email: String) -> Bool {
        let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let at = trimmed.firstIndex(of: "@") else { return false }
        let domain = trimmed[trimmed.index(after: at)...]
        return domain.contains(".")
    }

    static func isOwner(_ project: RemoteProject, userId: UUID?) -> Bool {
        guard let userId else { return false }
        return project.userId == userId
    }

    static func lookupUserIdByEmail(_ email: String) async throws -> UUID? {
        let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        struct LookupIdParams: Encodable {
            let p_email: String
        }

        let value: UUID? = try await client
            .rpc("lookup_user_id_by_email", params: LookupIdParams(p_email: trimmed))
            .execute()
            .value
        return value
    }

    struct UserEmailRow: Decodable {
        let userId: UUID
        let email: String

        enum CodingKeys: String, CodingKey {
            case userId = "user_id"
            case email
        }
    }

    static func searchUsersByEmail(_ query: String, limit: Int = 8) async throws -> [UserEmailRow] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else { return [] }

        struct SearchParams: Encodable {
            let p_query: String
            let p_limit: Int
        }

        return try await client
            .rpc("search_users_by_email", params: SearchParams(p_query: trimmed, p_limit: limit))
            .execute()
            .value
    }

    static func lookupUserEmails(_ userIds: [UUID]) async throws -> [UUID: String] {
        let unique = Array(Set(userIds))
        guard !unique.isEmpty else { return [:] }

        struct LookupEmailsParams: Encodable {
            let p_user_ids: [String]
        }

        let rows: [UserEmailRow] = try await client
            .rpc(
                "lookup_user_emails",
                params: LookupEmailsParams(p_user_ids: unique.map { $0.uuidString.lowercased() })
            )
            .execute()
            .value

        var map: [UUID: String] = [:]
        for row in rows {
            map[row.userId] = row.email
        }
        return map
    }

    private struct AccessUpdatePayload: Encodable {
        let access: [String]
    }

    private struct AccessUpdateRow: Decodable {
        let access: [String]?
    }

    static func setAccess(projectId: UUID, entries: [String]) async throws -> ShareState {
        let access = normalizeAccessEntries(entries)
        let rows: [AccessUpdateRow] = try await client
            .from("projects")
            .update(AccessUpdatePayload(access: access))
            .eq("id", value: projectId.uuidString.lowercased())
            .select("access")
            .execute()
            .value

        guard let first = rows.first else {
            return ShareState(access: access)
        }
        return ShareState(access: normalizeAccessEntries(first.access ?? []))
    }

    static func grant(
        project: RemoteProject,
        targetUserId: UUID,
        invitedEmail: String? = nil
    ) async throws -> ShareState {
        let emailKey = invitedEmail?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        var next = project.access.filter { $0 != emailKey }
        next.append(targetUserId.uuidString.lowercased())
        next = next.filter { $0 != project.userId.uuidString.lowercased() }
        return try await setAccess(projectId: project.id, entries: next)
    }

    static func grantPending(project: RemoteProject, email: String) async throws -> ShareState {
        let next = normalizeAccessEntries(project.access + [email])
            .filter { $0 != project.userId.uuidString.lowercased() }
        return try await setAccess(projectId: project.id, entries: next)
    }

    static func revoke(project: RemoteProject, targetUserId: UUID) async throws -> ShareState {
        let target = targetUserId.uuidString.lowercased()
        let next = project.access.filter { $0 != target }
        return try await setAccess(projectId: project.id, entries: next)
    }

    static func revokePending(project: RemoteProject, email: String) async throws -> ShareState {
        let target = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let next = project.access.filter { $0 != target }
        return try await setAccess(projectId: project.id, entries: next)
    }

    @discardableResult
    static func claimPendingProjectAccess() async throws -> Int {
        let value: Int = try await client
            .rpc("claim_pending_project_access")
            .execute()
            .value
        return value
    }

    static func notifyShareEmail(
        toEmail: String,
        projectName: String,
        projectId: UUID,
        ownerEmail: String?,
        isNewUser: Bool
    ) async throws {
        struct Body: Encodable {
            let toEmail: String
            let projectName: String
            let projectId: String
            let ownerEmail: String?
            let isNewUser: Bool
        }

        try await client.functions.invoke(
            "notify-project-share",
            options: FunctionInvokeOptions(
                body: Body(
                    toEmail: toEmail.trimmingCharacters(in: .whitespacesAndNewlines),
                    projectName: projectName,
                    projectId: projectId.uuidString.lowercased(),
                    ownerEmail: ownerEmail,
                    isNewUser: isNewUser
                )
            )
        )
    }
}
