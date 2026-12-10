'use client'

import { useFormatter, useLocale, useTranslations } from 'next-intl'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Line,
  LineChart,
  Pie,
  PieChart,
  XAxis,
  YAxis,
} from 'recharts'
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { CHANNEL_TYPES, type ChannelType } from '@/lib/types/channels'
import { CHANNEL_COLOR, ChannelIcon } from '@/components/channel-icon'
import { DONUT, LABEL, labelAngles, pointAt } from './donut-labels'
import type { AnalyticsData } from '@/lib/types/analytics'
import { ChartCard } from './chart-card'

/*
 * Chart conventions (see the dataviz method): colors come from theme
 * variables (--chart-*, --chart-funnel), one series = one color, 2px lines,
 * bars ≤ 24px with a 4px rounded data end, solid hairline grid, a tooltip on
 * every chart and a table view on every card. In RTL the category axis runs
 * right-to-left and the value axis sits on the right.
 */

const BAR_SIZE = 24
const GRID_STROKE = 'var(--border)'

function useRtl() {
  return useLocale() === 'ar'
}

type LabelBox = { x?: number | string; y?: number | string; width?: number | string; height?: number | string; value?: unknown }

/**
 * Value label just past a horizontal bar's data end. Recharts' own positions
 * are relative to where the rect starts, which is the wrong end once the
 * axis is reversed for RTL.
 */
function barEndLabel(rtl: boolean, formatValue: (value: number) => string) {
  function BarEndLabel({ x, y, width, height, value }: LabelBox) {
    const left = Number(x)
    const w = Number(width)
    const end = rtl ? Math.min(left, left + w) - 6 : Math.max(left, left + w) + 6
    return (
      <text
        x={end}
        y={Number(y) + Number(height) / 2}
        dy="0.35em"
        textAnchor={rtl ? 'end' : 'start'}
        className="fill-foreground text-xs"
      >
        {formatValue(Number(value))}
      </text>
    )
  }
  return BarEndLabel
}

// Color follows the channel, never its rank: the channel's own colour, the
// same one its glyph wears in every row (--channel-*, app/globals.css). The
// brand has few colours, so a channel's may equal a state's or a series'
// (the website's violet is the leads line's): the glyph and name say which
const CHANNEL_COLORS: Record<ChannelType, string> = CHANNEL_COLOR

export function OverTimeChart({ data }: { data: AnalyticsData }) {
  const t = useTranslations('analytics')
  const format = useFormatter()
  const rtl = useRtl()
  const weekly = data.range.granularity === 'week'

  const config = {
    conversations: { label: t('series.conversations'), color: 'var(--chart-1)' },
    leads: { label: t('series.leads'), color: 'var(--chart-2)' },
  } satisfies ChartConfig

  const label = (date: string) => {
    const d = new Date(`${date}T12:00:00Z`)
    return format.dateTime(d, { day: 'numeric', month: 'short' })
  }
  const empty = data.series.every((p) => p.conversations === 0 && p.leads === 0)

  return (
    <ChartCard
      title={t('charts.overTime.title')}
      description={weekly ? t('charts.overTime.weekly') : t('charts.overTime.daily')}
      empty={empty}
      table={{
        headers: [t('export.date'), t('series.conversations'), t('series.leads')],
        rows: data.series.map((p) => [label(p.date), p.conversations, p.leads]),
      }}
    >
      <ChartContainer config={config} className="aspect-auto h-72 w-full">
        <LineChart data={data.series} margin={{ top: 8, left: 8, right: 8 }} accessibilityLayer>
          <CartesianGrid vertical={false} stroke={GRID_STROKE} />
          <XAxis
            dataKey="date"
            reversed={rtl}
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            minTickGap={24}
            tickFormatter={label}
          />
          <YAxis
            orientation={rtl ? 'right' : 'left'}
            allowDecimals={false}
            tickLine={false}
            axisLine={false}
            width={32}
          />
          <ChartTooltip
            cursor={{ stroke: 'var(--border)' }}
            content={<ChartTooltipContent indicator="line" labelFormatter={(value) => label(String(value))} />}
          />
          <ChartLegend content={<ChartLegendContent />} />
          {(['conversations', 'leads'] as const).map((key) => (
            <Line
              key={key}
              isAnimationActive={false}
              dataKey={key}
              type="monotone"
              stroke={`var(--color-${key})`}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              dot={false}
              activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--card)' }}
            />
          ))}
        </LineChart>
      </ChartContainer>
    </ChartCard>
  )
}

export function ChannelsChart({ data }: { data: AnalyticsData }) {
  const t = useTranslations('analytics')
  // The owner's channel names, as the inbox says them
  const tChannels = useTranslations('channelNames')
  const format = useFormatter()

  const total = data.channels.reduce((sum, c) => sum + c.conversations, 0)
  const slices = data.channels.filter((c) => c.conversations > 0)
  const share = (n: number) => format.number(total ? n / total : 0, { style: 'percent', maximumFractionDigits: 1 })

  const config = Object.fromEntries(
    CHANNEL_TYPES.map((type) => [type, { label: tChannels(type), color: CHANNEL_COLORS[type] }])
  ) satisfies ChartConfig

  // Each slice wears its channel's glyph and share just outside it: which slice
  // is which never rests on colour, on screen or on paper
  const angles = labelAngles(slices.map((slice) => slice.conversations))
  const sliceLabel = ({ index }: { index?: number }) => {
    const slice = slices[index ?? -1]
    const angle = angles[index ?? -1]
    if (!slice || !angle) return null
    const from = pointAt(DONUT.outer + 1, angle.at)
    const to = pointAt(DONUT.outer + 7, angle.label)
    const centre = pointAt(DONUT.labelRadius, angle.label)
    const top = centre.y - LABEL.height / 2
    return (
      <g key={slice.channel}>
        {/* The line says which slice a nudged label belongs to */}
        <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke="var(--brand-muted)" strokeWidth={1} />
        <g data-slice-label={slice.channel}>
          {/* 14px, drawn in the icons' own 24 units: the globe has a width of its own, the brand glyphs none */}
          <svg x={centre.x - 7} y={top} width={14} height={14} viewBox="0 0 24 24">
            <ChannelIcon type={slice.channel} className="size-6" />
          </svg>
          <text x={centre.x} y={top + LABEL.height - 4} textAnchor="middle" className="fill-foreground text-xs tabular-nums">
            {share(slice.conversations)}
          </text>
        </g>
      </g>
    )
  }

  return (
    <ChartCard
      title={t('charts.channels.title')}
      description={t('charts.channels.description')}
      empty={total === 0}
      table={{
        headers: [t('series.channel'), t('series.conversations'), t('series.share')],
        rows: data.channels.map((c) => [tChannels(c.channel), c.conversations, share(c.conversations)]),
      }}
    >
      {slices.length < 2 ? (
        // A one-slice donut says nothing: state the fact instead
        <div className="flex h-56 flex-col items-center justify-center gap-1 text-center">
          <p className="text-4xl font-semibold">{share(slices[0]?.conversations ?? 0)}</p>
          <p className="text-sm text-muted-foreground">
            {t('charts.channels.single', {
              channel: slices[0] ? tChannels(slices[0].channel) : '—',
              count: slices[0]?.conversations ?? 0,
            })}
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-6">
          <ChartContainer config={config} className="aspect-square h-56">
            <PieChart accessibilityLayer>
              <ChartTooltip content={<ChartTooltipContent nameKey="channel" hideLabel />} />
              <Pie
                isAnimationActive={false}
                data={slices}
                dataKey="conversations"
                nameKey="channel"
                // In pixels: the labels around the ring are placed from the same numbers
                innerRadius={DONUT.inner}
                outerRadius={DONUT.outer}
                label={sliceLabel}
                labelLine={false}
                // Touching fills are told apart by a 1px card-ground stroke (globals.css)
                stroke="var(--card)"
                strokeWidth={1}
              >
                {slices.map((slice) => (
                  <Cell key={slice.channel} fill={`var(--color-${slice.channel})`} />
                ))}
              </Pie>
            </PieChart>
          </ChartContainer>
          {/* Legend with values: identity never rests on color alone */}
          <ul className="grid min-w-40 flex-1 gap-2 text-sm">
            {slices.map((slice) => (
              <li key={slice.channel} className="flex items-center gap-2">
                <span className="size-2.5 shrink-0 rounded-sm" style={{ background: CHANNEL_COLORS[slice.channel] }} />
                <ChannelIcon type={slice.channel} className="size-3.5" />
                <span className="flex-1">{tChannels(slice.channel)}</span>
                <span className="font-medium tabular-nums">{format.number(slice.conversations)}</span>
                <span className="w-14 text-end text-muted-foreground tabular-nums">{share(slice.conversations)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </ChartCard>
  )
}

export function PeakHoursChart({ data }: { data: AnalyticsData }) {
  const t = useTranslations('analytics')
  const rtl = useRtl()
  const config = { messages: { label: t('series.messages'), color: 'var(--chart-1)' } } satisfies ChartConfig
  const hour = (h: number) => `${String(h).padStart(2, '0')}:00`
  const busiest = data.peakHours.reduce((best, h) => (h.messages > best.messages ? h : best), data.peakHours[0])

  return (
    <ChartCard
      title={t('charts.peakHours.title')}
      description={
        busiest && busiest.messages > 0
          ? t('charts.peakHours.busiest', { hour: hour(busiest.hour) })
          : t('charts.peakHours.description')
      }
      empty={data.peakHours.every((h) => h.messages === 0)}
      table={{
        headers: [t('export.hour'), t('series.messages')],
        rows: data.peakHours.map((h) => [hour(h.hour), h.messages]),
      }}
    >
      <ChartContainer config={config} className="aspect-auto h-64 w-full">
        <BarChart data={data.peakHours} margin={{ top: 8, left: 8, right: 8 }} barCategoryGap={2} accessibilityLayer>
          <CartesianGrid vertical={false} stroke={GRID_STROKE} />
          <XAxis
            dataKey="hour"
            reversed={rtl}
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            interval={2}
            tickFormatter={(h: number) => String(h).padStart(2, '0')}
          />
          <YAxis orientation={rtl ? 'right' : 'left'} allowDecimals={false} tickLine={false} axisLine={false} width={32} />
          <ChartTooltip
            cursor={false}
            content={<ChartTooltipContent labelFormatter={(_, payload) => hour(Number(payload?.[0]?.payload?.hour ?? 0))} />}
          />
          <Bar isAnimationActive={false} dataKey="messages" fill="var(--color-messages)" maxBarSize={BAR_SIZE} radius={[4, 4, 0, 0]} />
        </BarChart>
      </ChartContainer>
    </ChartCard>
  )
}

export function FunnelChart({ data }: { data: AnalyticsData }) {
  const t = useTranslations('analytics')
  const format = useFormatter()
  const rtl = useRtl()

  const steps = [
    { key: 'conversations', value: data.funnel.conversations },
    { key: 'leads', value: data.funnel.leads },
    { key: 'appointments', value: data.funnel.booked },
    { key: 'attended', value: data.funnel.showedUp },
  ].map((step, i, all) => ({
    ...step,
    label: t(`charts.funnel.steps.${step.key}`),
    // rate from the previous stage
    rate: i > 0 && all[i - 1].value > 0 ? step.value / all[i - 1].value : null,
  }))
  const config = { value: { label: t('series.count') } } satisfies ChartConfig
  const pct = (r: number | null) => (r === null ? '' : format.number(r, { style: 'percent', maximumFractionDigits: 1 }))

  return (
    <ChartCard
      title={t('charts.funnel.title')}
      description={t('charts.funnel.description')}
      empty={steps.every((s) => s.value === 0)}
      table={{
        headers: [t('charts.funnel.stage'), t('series.count'), t('charts.funnel.fromPrevious')],
        rows: steps.map((s) => [s.label, s.value, pct(s.rate) || '—']),
      }}
    >
      <ChartContainer config={config} className="aspect-auto h-60 w-full">
        <BarChart
          data={steps}
          layout="vertical"
          // room past the longest bar for its value label
          margin={rtl ? { left: 40, right: 8 } : { left: 8, right: 40 }}
          barCategoryGap={8}
          accessibilityLayer
        >
          <XAxis type="number" hide reversed={rtl} />
          <YAxis
            type="category"
            dataKey="label"
            orientation={rtl ? 'right' : 'left'}
            tickLine={false}
            axisLine={false}
            width={90}
          />
          <ChartTooltip cursor={false} content={<ChartTooltipContent hideIndicator />} />
          {/* Charcoal bars on a muted track; the stage names carry the order */}
          <Bar
            isAnimationActive={false}
            dataKey="value"
            fill="var(--chart-funnel)"
            background={{ fill: 'var(--chart-funnel-track)', radius: 4 }}
            maxBarSize={BAR_SIZE}
            radius={rtl ? [4, 0, 0, 4] : [0, 4, 4, 0]}
          >
            <LabelList dataKey="value" content={barEndLabel(rtl, (v) => format.number(v))} />
          </Bar>
        </BarChart>
      </ChartContainer>
      <ol className="mt-2 grid grid-cols-3 gap-2 text-center text-xs text-muted-foreground">
        {steps.slice(1).map((step) => (
          <li key={step.key}>
            <span className="block text-sm font-medium text-foreground">{pct(step.rate) || '—'}</span>
            {t('charts.funnel.rateTo', { stage: step.label })}
          </li>
        ))}
      </ol>
    </ChartCard>
  )
}

export function LeadStatusChart({ data }: { data: AnalyticsData }) {
  const t = useTranslations('analytics')
  const tLeads = useTranslations('leads')
  const format = useFormatter()
  const rtl = useRtl()

  const rows = data.leadStatuses.map((s) => ({ ...s, label: tLeads(`status.${s.status}`) }))
  // Statuses are nominal: one series, one color
  const config = { leads: { label: t('series.leads'), color: 'var(--chart-1)' } } satisfies ChartConfig

  return (
    <ChartCard
      title={t('charts.leadStatus.title')}
      description={t('charts.leadStatus.description')}
      empty={rows.every((r) => r.leads === 0)}
      table={{ headers: [t('series.status'), t('series.leads')], rows: rows.map((r) => [r.label, r.leads]) }}
    >
      <ChartContainer config={config} className="aspect-auto h-64 w-full">
        <BarChart
          data={rows}
          layout="vertical"
          margin={rtl ? { left: 40, right: 8 } : { left: 8, right: 40 }}
          barCategoryGap={6}
          accessibilityLayer
        >
          <CartesianGrid horizontal={false} stroke={GRID_STROKE} />
          <XAxis type="number" hide reversed={rtl} allowDecimals={false} />
          <YAxis
            type="category"
            dataKey="label"
            orientation={rtl ? 'right' : 'left'}
            tickLine={false}
            axisLine={false}
            width={110}
          />
          <ChartTooltip cursor={false} content={<ChartTooltipContent hideIndicator />} />
          <Bar isAnimationActive={false} dataKey="leads" fill="var(--color-leads)" maxBarSize={BAR_SIZE} radius={rtl ? [4, 0, 0, 4] : [0, 4, 4, 0]}>
            <LabelList dataKey="leads" content={barEndLabel(rtl, (v) => format.number(v))} />
          </Bar>
        </BarChart>
      </ChartContainer>
    </ChartCard>
  )
}
