/** AI Elements Canvas adapted from https://registry.ai-sdk.dev/canvas.json (MIT). */
import { Background, ReactFlow, type ReactFlowProps } from '@xyflow/react'
import type { ReactNode } from 'react'
import '@xyflow/react/dist/style.css'

/**
 * Pan and inspect a desktop graph without editing its nodes or connections.
 * @param props - Graph, viewport options and controls.
 * @returns React Flow surface with a theme-aware dotted background.
 */
export function Canvas({ children, ...props }: ReactFlowProps): ReactNode {
  return (
    <ReactFlow
      fitView
      panOnDrag
      panOnScroll
      zoomOnDoubleClick={false}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      deleteKeyCode={null}
      edgesFocusable={false}
      {...props}
    >
      <Background gap={21} size={1} color="var(--counter-input)" bgColor="var(--counter-background)" />
      {children}
    </ReactFlow>
  )
}
