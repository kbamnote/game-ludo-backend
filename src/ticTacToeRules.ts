export type Mark = 'X' | 'O'
export type Cell = Mark | null
export type Board = Cell[]

const lines = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

export const emptyBoard = (): Board => Array<Cell>(9).fill(null)
export const otherMark = (mark: Mark): Mark => mark === 'X' ? 'O' : 'X'

export function boardResult(board: Board) {
  const line = lines.find(([a, b, c]) => board[a] !== null && board[a] === board[b] && board[a] === board[c])
  if (line) return { winner: board[line[0]], line }
  return board.every(Boolean) ? { winner: null, line: [] } : null
}
