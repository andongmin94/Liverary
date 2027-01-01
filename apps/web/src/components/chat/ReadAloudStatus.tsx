import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { useReadAloudPlayer } from "./useReadAloudPlayer";

export function ReadAloudStatus({ enabled }: { enabled: boolean }) {
  const gt = useGT();
  const { player, retry } = useReadAloudPlayer(enabled);
  if (player) return <player.ReadAloudBar />;
  if (!retry) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="warning" role="alert">
        <ComposerBanner.Row>
          <ComposerBanner.Content>{gt`Could not load the read-aloud player.`}</ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button type="button" size="xs" variant="ghost" onClick={retry}>
              {gt`Retry`}
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
