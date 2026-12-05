/** What the connectors offered decide about the MCP server: which helpers it serves and what they say. */
import type { Capability, ConnectorRegistry } from '@embassys/connector-sdk';

/** Every capability offered, one definition of each. */
export function capabilitiesOf(registry: ConnectorRegistry): Capability<unknown>[] {
  return [...registry.capabilities().values()];
}

/** Whether any capability's records carry files, so `get_attachment_download` is served. */
export function hasFiles(registry: ConnectorRegistry): boolean {
  return capabilitiesOf(registry).some((c) => c.keep?.files);
}

/** Whether any capability accepts staged uploads, so `upload_attachment` is served. */
export function hasUploads(registry: ConnectorRegistry): boolean {
  return capabilitiesOf(registry).some((c) => c.uploads !== undefined);
}

/** Whether any capability's records open in full, so `get_record_details` is served. */
export function opensRecords(registry: ConnectorRegistry): boolean {
  return capabilitiesOf(registry).some((c) => c.keep?.details);
}

/** The capability a tool serves; undefined for a helper or a tool this server lacks. */
export function capabilityNamed(
  registry: ConnectorRegistry,
  tool: string,
): Capability<unknown> | undefined {
  return capabilitiesOf(registry).find((c) => c.toolName === tool);
}
