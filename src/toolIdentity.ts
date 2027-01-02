/** The tools this extension can install and manage itself.
 *
 * Kept in a leaf module so version parsing and installation can share it
 * without importing each other.
 */
export type ToolName = "v" | "vls"
