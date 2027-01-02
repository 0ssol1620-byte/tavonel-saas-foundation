/**
 * Whether the web upload sends the file's name on the confirmation (`displayFilename`, s59 P1-3b).
 *
 * Off -- the default: the confirmation body carries no name. A file name is customer content and may
 * be personal data, so this stays off until /privacy and /subprocessors say that names are stored and
 * returned to connected agents, which pass them to their model provider. The server stores nothing
 * until migration 20270101100000 is applied.
 *
 * Code-owned like the intake switches: it reads no environment, so turning it on is a reviewed code
 * change.
 */
export const DISPLAY_FILENAME_SEND_ENABLED: boolean = false;

/** The field to spread into a confirmation body: empty while the switch is off. */
export function displayFilenameField(
  name: string, enabled: boolean = DISPLAY_FILENAME_SEND_ENABLED,
): { displayFilename?: string } {
  return enabled && name ? { displayFilename: name } : {};
}
