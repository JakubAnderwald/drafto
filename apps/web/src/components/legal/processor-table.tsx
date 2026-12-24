export interface Processor {
  service: string;
  purpose: string;
  dataShared: string;
}

export interface ProcessorTableProps {
  /** The column headings: service, purpose, data shared. */
  columns: readonly [service: string, purpose: string, dataShared: string];
  processors: readonly Processor[];
}

/** The privacy policy's table of services that receive data. */
export function ProcessorTable({ columns, processors }: Readonly<ProcessorTableProps>) {
  return (
    <div className="bg-surface-lowest my-8 overflow-x-auto rounded-lg shadow-sm">
      {/* Explicit roles keep the table semantics when it stacks into cards on phones. */}
      <table role="table">
        <thead role="rowgroup">
          <tr role="row">
            {columns.map((column) => (
              <th key={column} role="columnheader">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {processors.map(({ service, purpose, dataShared }) => (
            <tr key={service} role="row">
              {/* `data-label` repeats the column name for the stacked phone layout (globals.css). */}
              {[service, purpose, dataShared].map((cell, index) => (
                <td key={columns[index]} role="cell" data-label={columns[index]}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
