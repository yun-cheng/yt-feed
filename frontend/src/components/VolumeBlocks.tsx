/** How much of the volume each block stands for. */
export const VOLUME_BLOCK = 10

/** The volume as ten blocks. A key or the wheel, which move by 5, can leave one
 *  half full. The caller sets the width and the gaps. */
export default function VolumeBlocks({ volume, className }: { volume: number; className: string }) {
  return (
    <div aria-hidden data-testid="volume-blocks" className={`pointer-events-none flex h-1.5 ${className}`}>
      {Array.from({ length: 100 / VOLUME_BLOCK }, (_, i) => (
        <div key={i} className="flex-1 overflow-hidden rounded-[2px] bg-white/25 first:rounded-l-[3px] last:rounded-r-[3px]">
          <div
            className="h-full bg-white"
            style={{ width: `${Math.max(0, Math.min(1, volume / VOLUME_BLOCK - i)) * 100}%` }}
          />
        </div>
      ))}
    </div>
  )
}
