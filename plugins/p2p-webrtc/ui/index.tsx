import type * as MagnesiumParts from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import type * as ReactTypes from "react";
import { registerP2pWebrtcUi as registerClientUi } from "./client.mjs";

export type PluginSlotContext = {
  client: ThermiteClient;
  pluginId: string;
  navigate?: (hash: string) => void;
  onClose?: () => void;
  onRefresh?: () => void;
};

export type ThermitePluginRuntime = {
  readonly React: typeof ReactTypes;
  readonly magnesium: Readonly<{ readonly parts: typeof MagnesiumParts }>;
  registerSlot(spec: {
    id: string;
    slot: "setup.section" | "compute.add_machine";
    label?: string;
    pluginName: string;
    order?: number;
    render: (ctx: PluginSlotContext) => ReactTypes.ReactNode;
  }): () => void;
};

export function registerP2pWebrtcUi(runtime?: ThermitePluginRuntime): () => void {
  return registerClientUi(runtime);
}
