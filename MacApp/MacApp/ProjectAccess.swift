import Foundation
import Supabase

enum ProjectAccess {
    private static var client: SupabaseClient { SupabaseConfig.client }

    static func normalizeAccessIds(_ raw: Any?) -> [UUID] {
        guard let array = raw as? [Any] else { return [] }
        var ids: [UUID] = []
        for entry in array {
            if let text = entry as? String, let id = UUID(uuidString: text) {
                ids.append(id)
                continue
            }
            if let dict = entry as? [String: Any] {
                let value = dict["user_id"] ?? dict["userId"] ?? dict["id"]
                if let text = value as? String, let id = UUID(uuidString: text) {
                    ids.append(id)
                }
            }
        }
        return Array(Set(ids))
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
            .rpc("lookup_user_emails", params: LookupEmailsParams(p_user_ids: unique.map { $0.uuidString.lowercased() }))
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

    static func setAccess(projectId: UUID, accessIds: [UUID]) async throws -> [UUID] {
        let normalized = Array(Set(accessIds)).map { $0.uuidString.lowercased() }
        let rows: [AccessUpdateRow] = try await client
            .from("projects")
            .update(AccessUpdatePayload(access: normalized))
            .eq("id", value: projectId.uuidString.lowercased())
            .select("access")
            .execute()
            .value

        guard let first = rows.first else { return accessIds }
        return (first.access ?? []).compactMap { UUID(uuidString: $0) }
    }

    static func grant(project: RemoteProject, targetUserId: UUID) async throws -> [UUID] {
        var next = Set(project.access)
        next.insert(targetUserId)
        next.remove(project.userId)
        return try await setAccess(projectId: project.id, accessIds: Array(next))
    }

    static func revoke(project: RemoteProject, targetUserId: UUID) async throws -> [UUID] {
        let next = project.access.filter { $0 != targetUserId }
        return try await setAccess(projectId: project.id, accessIds: next)
    }

    /// Best-effort invite email. Grant already succeeded if this fails.
    static func notifyShareEmail(
        toEmail: String,
        projectName: String,
        projectId: UUID,
        ownerEmail: String?
    ) async throws {
        struct Body: Encodable {
            let toEmail: String
            let projectName: String
            let projectId: String
            let ownerEmail: String?
        }

        try await client.functions.invoke(
            "notify-project-share",
            options: FunctionInvokeOptions(
                body: Body(
                    toEmail: toEmail.trimmingCharacters(in: .whitespacesAndNewlines),
                    projectName: projectName,
                    projectId: projectId.uuidString.lowercased(),
                    ownerEmail: ownerEmail
                )
            )
        )
    }
}
