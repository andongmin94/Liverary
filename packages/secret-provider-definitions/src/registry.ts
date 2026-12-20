import { makeSecretProviderDefinitionRegistry } from "@liverary/secret-provider-core/shared/definition";
import * as OnePassword from "@liverary/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
