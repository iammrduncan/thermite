import {
  Act,
  DiffView,
  HairlineList,
  HairlineRow,
  Histogram,
  type HistogramBucket,
  KpiCell,
  KpiStrip,
  Segmented,
  Status,
  StepChart,
  type StepChartPoint,
  Tabs,
  TraceItem,
  TraceList,
  UtilBar,
  Workbench,
  WorkbenchBar,
  WorkbenchSubbar,
} from "@iammrduncan/magnesium/parts";
import { useState } from "react";

const POINTS: StepChartPoint[] = [
  { id: "a-5", seq: 5, label: "#5", value: 1289, status: "promoted" },
  { id: "a-8", seq: 8, label: "#8", value: 1264, status: "neutral" },
  { id: "a-12", seq: 12, label: "#12", value: 1326, status: "promoted" },
  { id: "a-19", seq: 19, label: "#19", value: 1354, status: "promoted" },
  { id: "a-24", seq: 24, label: "#24", value: 1381, status: "promoted" },
  { id: "a-31", seq: 31, label: "#31", value: 1408, status: "promoted" },
  { id: "a-35", seq: 35, label: "#35", value: 1429, status: "regressed" },
  { id: "a-39", seq: 39, label: "#39", value: 1482, status: "promoted" },
  { id: "a-42", seq: 42, label: "#42 hold", value: 1621, status: "held" },
  { id: "a-43", seq: 43, label: "#43", value: 1576, status: "running" },
];

const SAMPLE_DIFF = `diff --git a/kernels/prefill.cu b/kernels/prefill.cu
--- a/kernels/prefill.cu
+++ b/kernels/prefill.cu
@@ -118,6 +118,8 @@ __global__ void prefill_tile_kernel(const half* q, const half* k) {
-  constexpr int kTile = 64;
-  __shared__ half smem[kTile * 64];
+  constexpr int kTile = 128;
+  constexpr int kPad = 8;
+  __shared__ half smem[kTile * (64 + kPad)];
   const int lane = threadIdx.x & 31;
   __syncthreads();
 }`;

const BUCKETS: HistogramBucket[] = Array.from({ length: 24 }, (_, i) => ({
  label: `${String(12 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 === 0 ? "00" : "30"}`,
  total: 6 + ((i * 7) % 14),
  good: i % 4 === 0 ? 2 : 1,
  working: i % 3 === 0 ? 3 : 2,
  needs: i === 19 ? 2 : 0,
  wrong: i === 11 ? 2 : 0,
}));

export default function WorkbenchShowcase() {
  const [tab, setTab] = useState("summary");
  const [mode, setMode] = useState<"split" | "stream">("split");
  const [selectedPoint, setSelectedPoint] = useState("a-42");
  const [selectedRange, setSelectedRange] = useState<[number, number] | null>([16, 19]);

  return (
    <div className="flex flex-col gap-6">
      <div className="overflow-hidden rounded-md border">
        <Workbench>
          <WorkbenchBar
            crumbs={[{ label: "Campaigns", href: "#campaigns" }]}
            title="prefill-cuda"
            meta="r-402 · gpu-01 > RTX 4090"
            state={<Status tone="working">Running</Status>}
            actions={
              <>
                <Act look="plain">Pause</Act>
                <Act look="main">Steer</Act>
              </>
            }
          />
          <WorkbenchSubbar
            tabs={
              <Tabs
                label="Run views"
                tabs={[
                  { id: "summary", label: "Summary" },
                  { id: "trace", label: "Live trace" },
                  { id: "attempts", label: "Attempts", count: 43 },
                ]}
                chosen={tab}
                onChoose={setTab}
              />
            }
            end={
              <Segmented
                label="Layout direction"
                options={[
                  { value: "split", label: "Split" },
                  { value: "stream", label: "Stream" },
                ]}
                chosen={mode}
                onChoose={setMode}
                small
              />
            }
          />
          <KpiStrip columns={5}>
            <KpiCell
              label="Champion"
              value="1,482 tok/s"
              delta="+18.4%"
              deltaTone="good"
              sub="vs 1,252 baseline"
            />
            <KpiCell
              label="Verdicts"
              value="6 promoted"
              delta="· 1 held"
              deltaTone="needs"
              sub="43 total · 1 invalid"
            />
            <KpiCell label="Active lanes" value="2 workers" sub="Judge measuring #43 (3/6)" />
            <KpiCell label="Noise & breakers" value="±0.8% A/A" sub="0/3 infra · 1/5 invalid" />
            <KpiCell
              label="Usage & cost"
              value="142.8k tok"
              delta="$0.42"
              sub="118k in (64k cached) · 24.8k out"
            />
          </KpiStrip>

          <div
            className={
              mode === "split"
                ? "grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_360px]"
                : "flex flex-col gap-4 p-4"
            }
          >
            <div className="flex min-w-0 flex-col gap-4">
              <StepChart
                title="Prefill throughput"
                headline="1,482 tok/s"
                delta="+18.4% vs baseline"
                deltaTone="good"
                baseline={1252}
                unit="tok/s"
                points={POINTS}
                selectedId={selectedPoint}
                onSelect={setSelectedPoint}
              />
              <DiffView diff={SAMPLE_DIFF} stats="lane-1 · 2.4s" maxHeight="max-h-60" />
            </div>

            <div className="flex min-w-0 flex-col gap-4">
              <TraceList>
                <TraceItem
                  who="judge"
                  title="Interleaved block 3/6 on attempt #43"
                  tone="working"
                  meta="2.4s"
                  badge="live"
                  defaultOpen
                  body="block 1/6 (A/B): base=1481.4 tok/s  cand=1576.2 tok/s (+6.4%)\nblock 2/6 (B/A): base=1483.1 tok/s  cand=1578.0 tok/s (+6.4%)"
                />
                <TraceItem
                  who="lane-1"
                  title="Submitted patch widening shared memory stride"
                  tone="good"
                  meta="14:02:11"
                  action={
                    <Act className="h-6 px-2 text-xs" onClick={() => setSelectedPoint("a-43")}>
                      Diff
                    </Act>
                  }
                  body="diff --git a/kernels/prefill.cu b/kernels/prefill.cu (+3 -2)"
                />
                <TraceItem
                  who="control"
                  title="Held attempt #42 for owner review"
                  tone="needs"
                  meta="14:00:48"
                />
              </TraceList>

              <HairlineList label="Device pool">
                <HairlineRow selected>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    gpu-01 &gt; RTX 4090
                  </span>
                  <UtilBar pct={88} tone="working" />
                </HairlineRow>
                <HairlineRow>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    mac-01 &gt; M3 Max
                  </span>
                  <UtilBar pct={42} tone="good" />
                </HairlineRow>
              </HairlineList>
            </div>
          </div>
        </Workbench>
      </div>

      <div className="overflow-hidden rounded-md border">
        <Histogram
          buckets={BUCKETS}
          selectedRange={selectedRange}
          onSelectRange={setSelectedRange}
          caption="Events over time (24 buckets)"
        />
      </div>
    </div>
  );
}
