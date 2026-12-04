import {
  Count,
  NavAccount,
  NavDivider,
  NavItem,
  NavLine,
  NavList,
} from "@iammrduncan/magnesium/parts";
import {
  CpuIcon,
  FlaskConicalIcon,
  HouseIcon,
  MoonIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";

export default function SidebarLines() {
  return (
    <div className="flex max-w-[256px] flex-col gap-0.5 rounded-md border bg-sidebar p-2">
      <NavLine href="#" icon={HouseIcon} label="Home" chosen end={<Count>2</Count>} />
      <NavLine href="#" icon={CpuIcon} label="Compute" end={<Count tone="none">3</Count>} />
      <NavDivider />
      <NavLine
        href="#"
        icon={FlaskConicalIcon}
        label="Campaigns"
        beside={{ href: "#", icon: PlusIcon, label: "New campaign" }}
      />
      <NavList>
        <NavItem href="#" tone="working" label="prefill-cuda" word="+18.4%" />
        <NavItem href="#" tone="needs" label="quant-bench" word="4/5" />
        <NavItem href="#" tone="none" label="matmul-cpu" word="paused" />
      </NavList>
      <NavDivider />
      <NavLine href="#" icon={SettingsIcon} label="Setup" />
      <NavLine icon={MoonIcon} label="Dark theme" onClick={() => {}} />
      <NavAccount name="owner" version="v1.0" onSignOut={() => {}} />
    </div>
  );
}
