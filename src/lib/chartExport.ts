/** Downloads for the projection charts: a CSV of the plotted series, and a PNG of the rendered chart. */

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Saves CSV text as a file. A byte-order mark is added so Excel reads non-ASCII names correctly. */
export function downloadCsv(filename: string, csv: string) {
  downloadBlob(new Blob([`﻿${csv}`], { type: "text/csv;charset=utf-8" }), filename)
}

const CSS_VAR = /var\((--[\w-]+)\)/g
const TRANSPARENT = /^rgba\(0,\s*0,\s*0,\s*0\)$|^transparent$/

/** Saves the chart inside `container` as a 2x PNG on the card's background. Colours are CSS variables, which an
 *  exported image cannot resolve, so their current values are written into the copy before it is drawn. */
export async function downloadChartPng(container: HTMLElement, filename: string): Promise<void> {
  const svg = container.querySelector("svg.recharts-surface")
  if (!(svg instanceof SVGSVGElement)) return
  const rect = svg.getBoundingClientRect()
  const width = Math.round(rect.width)
  const height = Math.round(rect.height)
  if (!width || !height) return

  const root = getComputedStyle(document.documentElement)
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  clone.setAttribute("width", String(width))
  clone.setAttribute("height", String(height))
  const xml = new XMLSerializer()
    .serializeToString(clone)
    .replace(CSS_VAR, (_, name: string) => root.getPropertyValue(name).trim() || "#000")

  const host = container.closest(".bg-card") ?? container
  const background = getComputedStyle(host).backgroundColor
  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error("The chart could not be drawn for export."))
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`
  })

  const scale = 2
  const canvas = document.createElement("canvas")
  canvas.width = width * scale
  canvas.height = height * scale
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.fillStyle = TRANSPARENT.test(background) ? "#ffffff" : background
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  canvas.toBlob((blob) => {
    if (blob) downloadBlob(blob, filename)
  }, "image/png")
}

/** Today as YYYY-MM-DD, for export file names. */
export function todayStamp(): string {
  return new Date().toISOString().slice(0, 10)
}
