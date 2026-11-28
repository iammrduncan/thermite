import { CopyId, PluginIcon, SecretInput, SecretValue } from "@iammrduncan/magnesium/parts";
import { GalleryArt, GalleryMark } from "../demo-brand.tsx";

const DEMO_BEARER_TOKEN = "thm_tok_gallery_preview_value";

export default function BrandSlotsAndIds() {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-8">
        <span className="flex items-center gap-2 text-base font-semibold">
          <GalleryMark /> Host brand slot
        </span>
        <GalleryArt size="medium" />
        <div className="flex items-center gap-2">
          <PluginIcon iconKey="com.usethermite/git-sync" size={32} />
          <PluginIcon iconKey="com.usethermite/web-pairing" size={32} />
          <PluginIcon iconKey="com.usethermite/knowledge-semantic" size={32} />
        </div>
        <CopyId id="run-0007" label="the run's ID" />
      </div>

      <div className="flex flex-wrap items-center gap-6 border-t pt-6">
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-quiet">Masked secret with Copy &amp; optional reveal</span>
          <SecretValue value={DEMO_BEARER_TOKEN} label="API token" allowReveal />
        </div>
        <div className="flex w-full max-w-xs flex-col gap-1.5">
          <span className="text-xs text-quiet">Masked secret input</span>
          <SecretInput label="API token" placeholder="Paste bearer token" />
        </div>
      </div>
    </div>
  );
}
