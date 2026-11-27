/**
 * `@embassys/server/client-contract`: the names the client API gives what
 * a permission covers (template refs, connector slugs, a permission's
 * params), read from the connector plugins (D109, D111). `ClientContract`
 * reads them from a server's own plugins; the functions read them from
 * `defaultConnectors()`, for code outside a server such as an importer.
 */
export {
  capabilityOfTemplate,
  ClientContract,
  defaultClientContract,
  envoyConnector,
  envoyNames,
  envoyParams,
  inputOfParams,
  linkParams,
  templateRefs,
  type CapabilityNames,
  type ClientNames,
  type ConnectorNames,
  type EnvoyNames,
} from '../client-contract.ts';
