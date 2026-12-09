// ABOUTME: Namespaces of the Kiro memory service's modeled error shapes.
// ABOUTME: Separate from memory.ts so tests can substitute made-up namespaces.

/**
 * Namespaces of the memory service's modeled error shapes, as they appear in a
 * Smithy RPCv2 `__type` (`<namespace>#<Name>`).
 */

/** The namespace of the errors the memory service's own model declares. */
export const MEMORY_SERVICE_NAMESPACE = "com.amazon.kirowebportalservice";

/** The namespace of the validation error the service framework answers before an operation runs. */
export const MEMORY_VALIDATION_NAMESPACE = "com.amazon.coral.validate";
