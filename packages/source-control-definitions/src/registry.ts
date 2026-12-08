import { makeSourceControlDefinitionRegistry } from "@t3tools/source-control-core/shared/definition";
import * as GitHub from "@t3tools/source-control-github/shared/definition";
import * as GitLab from "@t3tools/source-control-gitlab/shared/definition";

/**
 * GitHub comes first as the client default for unknown hosts. GitLab's `/-/` routes claim before
 * GitHub's, which a nested project path can also match.
 */
export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry(
  [GitHub.definition, GitLab.definition],
  { claimChangeRequestUrlsFirst: [GitLab.definition.kind] },
);
