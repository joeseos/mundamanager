'use client';

import React from 'react';
import { cn } from '@/app/lib/utils';
import { Button } from './button';

export interface ListColumn {
  key: string;
  label: string;
  align?: 'left' | 'right' | 'center';
  width?: string;
  cellClassName?: string;
  render?: (value: any, item: any, index?: number) => React.ReactNode;
}

export interface ListAction {
  label?: string;
  icon?: React.ReactNode;
  onClick: (item: any) => void;
  variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link' | 'success' | 'outline_accept' | 'outline_cancel' | 'outline_remove';
  size?: 'default' | 'sm' | 'lg' | 'icon';
  disabled?: (item: any) => boolean;
  visible?: (item: any) => boolean;
  className?: string;
  title?: string;
}

export interface ListProps<T = any> {
  title: React.ReactNode;
  /** Extra classes on the title heading (e.g. flex layout for a trailing badge). */
  titleClassName?: string;
  description?: React.ReactNode;
  items: T[];
  columns: ListColumn[];
  actions?: ListAction[];
  onAdd?: () => void;
  addButtonText?: string;
  addButtonDisabled?: boolean;
  /** Shown inside the Add button, e.g. a count bubble. */
  addButtonBadge?: React.ReactNode;
  emptyMessage?: string;
  /** Full-width last row of the table, shown in place of the empty message when there are no items. */
  footer?: React.ReactNode;
  className?: string;
  isLoading?: boolean;
  sortBy?: (a: T, b: T) => number;
  headerActions?: React.ReactNode;
  rowClassName?: (item: T) => string;
  /** Extra classes on the Action header, e.g. a min width so lists stacked on one page line up. */
  actionsClassName?: string;
}

export function List<T = any>({
  title,
  titleClassName,
  description,
  items,
  columns,
  actions = [],
  onAdd,
  addButtonText = "Add",
  addButtonDisabled,
  addButtonBadge,
  emptyMessage = "No items yet.",
  footer,
  className = "",
  isLoading = false,
  sortBy,
  headerActions,
  rowClassName,
  actionsClassName
}: ListProps<T>) {
  // Sort items if sortBy function is provided
  const sortedItems = sortBy ? [...items].sort(sortBy) : items;
  const columnCount = columns.length + (actions.length > 0 ? 1 : 0);

  const getAlignmentClass = (align?: string) => {
    switch (align) {
      case 'right':
        return 'text-right';
      case 'center':
        return 'text-center';
      default:
        return 'text-left';
    }
  };

  const renderCellContent = (column: ListColumn, item: T, index: number): React.ReactNode => {
    if (column.render) {
      return column.render(item[column.key as keyof T], item, index);
    }
    const value = item[column.key as keyof T];
    // Convert the value to a string or return null if it's null/undefined
    if (value === null || value === undefined) {
      return null;
    }
    return String(value);
  };

  // cn so a caller's own spacing overrides mt-6 instead of losing to it
  return (
    <div className={cn('mt-6', className)}>
      <div className="flex flex-wrap justify-between items-center mb-2">
        <h2 className={`text-xl md:text-2xl font-bold${titleClassName ? ` ${titleClassName}` : ''}`}>{title}</h2>
        {(headerActions || onAdd) && (
          <div className="flex flex-wrap items-center gap-2">
            {headerActions}
            {onAdd && (
              <Button
                onClick={onAdd}
                className="relative bg-neutral-900 hover:bg-gray-800 text-white"
                disabled={isLoading || (addButtonDisabled === true)}
              >
                {addButtonText}
                {addButtonBadge}
              </Button>
            )}
          </div>
        )}
      </div>

      {description && <div className="mb-2">{description}</div>}

      <div>
        <div className="overflow-x-auto">
          <table className="w-full table-auto">
            {(sortedItems.length > 0) && (
              <thead>
                <tr className="bg-muted">
                  {columns.map((column) => (
                    <th 
                      key={column.key}
                      className={`px-1 py-1 ${getAlignmentClass(column.align)}`}
                      style={column.width ? { width: column.width } : undefined}
                    >
                      {column.label}
                    </th>
                  ))}
                  {actions.length > 0 && (
                    <th className={cn("px-1 py-1 text-right", actionsClassName)}>Action</th>
                  )}
                </tr>
              </thead>
            )}
            <tbody>
              {sortedItems.length === 0 && !footer ? (
                <tr>
                  <td 
                    colSpan={columnCount} 
                    className="text-muted-foreground italic text-center py-4"
                  >
                    {isLoading ? "Loading..." : emptyMessage}
                  </td>
                </tr>
              ) : (
                sortedItems.map((item, index) => (
                  <tr key={index} className={`border-t ${rowClassName?.(item) || ''}`}>
                    {columns.map((column) => (
                      <td 
                        key={column.key}
                        className={`px-1 py-1 ${getAlignmentClass(column.align)} ${column.cellClassName || ''}`}
                      >
                        {renderCellContent(column, item, index)}
                      </td>
                    ))}
                    {actions.length > 0 && (
                      <td className="px-1 py-1">
                        <div className="flex justify-end gap-1">
                          {actions
                            .filter((action) => !action.visible || action.visible(item))
                            .map((action, actionIndex) => (
                            <Button
                              key={actionIndex}
                              variant={action.variant || 'destructive'}
                              size={action.size || 'sm'}
                              onClick={() => action.onClick(item)}
                              disabled={action.disabled ? action.disabled(item) : false}
                              className={`text-xs px-1.5 h-6 ${action.className || ''}`}
                              title={action.title}
                            >
                              {action.icon || action.label}
                            </Button>
                          ))}
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
              {footer && (
                <tr className={sortedItems.length > 0 ? 'border-t' : undefined}>
                  <td colSpan={columnCount} className="px-1 py-1">{footer}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}