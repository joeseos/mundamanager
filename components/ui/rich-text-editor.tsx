"use client";

import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { TextStyle } from '@tiptap/extension-text-style';
import { Color } from '@tiptap/extension-color';
import TextAlign from '@tiptap/extension-text-align';
import Placeholder from '@tiptap/extension-placeholder';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { UserMention } from '@/components/ui/rich-text-mention';
import { ForumPollBlock, findPoll } from '@/components/ui/rich-text-poll';

// Upper bound for a user-chosen display width, in CSS px.
const MAX_IMAGE_WIDTH = 2000;
const IMAGE_WIDTH_PRESETS = [
  { label: 'Small', width: 300 },
  { label: 'Medium', width: 450 },
  { label: 'Large', width: 600 },
] as const;

/** Parses a display width; anything that is not a positive integer becomes null (= original size). */
const normaliseImageWidth = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(Math.round(n), MAX_IMAGE_WIDTH);
};

// Extend Image to support alignment and an optional display width
const CustomImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      align: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-align'),
        renderHTML: (attributes) => {
          if (!attributes.align) {
            return {};
          }
          return { 'data-align': attributes.align };
        },
      },
      // Display width in px. Rendered as the HTML `width` attribute; the
      // `h-auto` / `max-w-full` classes keep the aspect ratio and stop it
      // overflowing narrow containers. null = natural size.
      width: {
        default: null,
        parseHTML: (element) => normaliseImageWidth(element.getAttribute('width')),
        renderHTML: (attributes) => {
          if (!attributes.width) {
            return {};
          }
          return { width: attributes.width };
        },
      },
    };
  },
});
import { Button } from '@/components/ui/button';
import {
  LuItalic, 
  LuUnderline, 
  LuLink, 
  LuAlignLeft, 
  LuAlignCenter, 
  LuAlignRight, 
  LuAlignJustify,
  LuHeading1, 
  LuHeading2, 
  LuHeading3,
  LuPalette,
  LuImage,
  LuUnlink,
  LuList,
  LuListOrdered,
  LuStrikethrough,
  LuChartBar,
  LuTable
} from "react-icons/lu";
import { BiSolidQuoteRight } from "react-icons/bi";
import { HiMiniBold } from "react-icons/hi2";
import { useState, useEffect, useRef, useImperativeHandle, forwardRef, useCallback } from 'react';
import '@/components/ui/rich-text-editor.css';
import { useRichTextImages } from '@/hooks/use-rich-text-images';

export interface RichTextEditorHandle {
  finalizeAssets: (currentHtml: string) => Promise<string>;
  discardAssets: () => Promise<void>;
  /** Replace editor HTML without emitting onChange (caller owns draft state). */
  setContent: (html: string) => void;
  /** Add HTML after the document's last block, emitting onChange. */
  appendContent: (html: string) => void;
}

export interface RichTextEditorProps {
  content: string;
  onChange: (content: string) => void;
  placeholder?: string;
  className?: string;
  charLimit?: number;
  campaignId?: string; // Optional campaign ID for image uploads (Campaign Pack layout)
  storageBucket?: string; // Storage bucket for uploads; defaults to 'users-images'
  storageBasePath?: string; // Folder owning this editor's images, e.g. 'user-guide/n23'
  filePrefix?: string; // Final file name prefix for promoted uploads; defaults to 'pack'
  maxImages?: number | null; // Max hosted images; null = unlimited; defaults to 5
  enableImages?: boolean; // When false, hide all image upload/hotlink UI
  enableMentions?: boolean; // When true, typing @ suggests users to mention
  enablePolls?: boolean; // When true, the toolbar can add one forum poll
  enableTables?: boolean; // When true, the toolbar can add and edit tables
  stickyWithinScrollContainer?: boolean; // When true, sticky toolbar follows nearest scrollable parent
  // Matches the notification sanitizer: headings 1–3, no code, no horizontal rule.
  notificationFormatting?: boolean;
}

const colors = [
  { name: 'Default', value: 'inherit' },
  { name: 'Red', value: '#ef4444' },
  { name: 'Orange', value: '#f97316' },
  { name: 'Yellow', value: '#eab308' },
  { name: 'Green', value: '#22c55e' },
  { name: 'Blue', value: '#3b82f6' },
  { name: 'Purple', value: '#a855f7' },
  { name: 'Pink', value: '#ec4899' },
  { name: 'Gray', value: '#6b7280' },
  { name: 'Black', value: '#000000' },
  { name: 'Dark Red', value: '#dc2626' },
  { name: 'Dark Blue', value: '#1d4ed8' },
];

export const RichTextEditor = forwardRef<RichTextEditorHandle, RichTextEditorProps>(function RichTextEditor(
  {
    content,
    onChange,
    placeholder,
    className,
    charLimit,
    campaignId,
    storageBucket,
    storageBasePath,
    filePrefix,
    maxImages,
    enableImages,
    enableMentions = false,
    enablePolls = false,
    enableTables = false,
    stickyWithinScrollContainer = false,
    notificationFormatting = false,
  }: RichTextEditorProps,
  ref
) {
  const [showColorPicker, setShowColorPicker] = useState(false);
  const [showLinkInput, setShowLinkInput] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [showImageInput, setShowImageInput] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  const [imageWidth, setImageWidth] = useState(''); // '' = original size
  const [isEditingImage, setIsEditingImage] = useState(false);
  const [showTableMenu, setShowTableMenu] = useState(false);
  const [isToolbarFloating, setIsToolbarFloating] = useState(false);
  const [, forceUpdate] = useState({});
  const colorPickerRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLDivElement>(null);
  const tableMenuRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  

  // Ref to hold the image insertion function (set after editor is ready)
  const insertImageRef = useRef<((url: string) => void) | null>(null);

  // Callbacks for the image hook
  const handleImageInserted = useCallback((url: string) => {
    insertImageRef.current?.(url);
  }, []);

  const handleCloseImageInput = useCallback(() => {
    setShowImageInput(false);
    setIsEditingImage(false);
    setImageUrl('');
  }, []);

  // Image asset management hook
  const {
    isUploadingImage,
    uploadsEnabled,
    maxImages: imageLimit,
    uploadedImageCount,
    hostedImageToRemove,
    fileInputRef,
    setHostedImageToRemove,
    isHostedImage,
    handleFileUpload,
    removeHostedImage,
    finalizeAssets,
    discardAssets,
  } = useRichTextImages({
    campaignId,
    bucket: storageBucket,
    basePath: storageBasePath,
    filePrefix,
    content,
    maxImages,
    onImageInserted: handleImageInserted,
    onCloseImageInput: handleCloseImageInput,
  });

  const imageLimitReached = imageLimit !== null && uploadedImageCount >= imageLimit;

  const editor = useEditor({
    extensions: [
      StarterKit.configure(
        notificationFormatting
          ? {
              link: false,
              heading: { levels: [1, 2, 3] as [1, 2, 3] },
              code: false,
              codeBlock: false,
              horizontalRule: false,
            }
          : { link: false },
      ),
      Link.configure({
        openOnClick: false,
        HTMLAttributes: {
          class: 'text-blue-600 underline cursor-pointer',
        },
      }),
      TextStyle,
      Color,
      TextAlign.configure({
        types: ['heading', 'paragraph'],
      }),
      Placeholder.configure({
        placeholder: placeholder || 'Start typing...',
      }),
      CustomImage.configure({
        HTMLAttributes: {
          class: 'max-w-full h-auto rounded-md my-2',
        },
      }),
      ...(enableMentions ? [UserMention] : []),
      ...(enablePolls ? [ForumPollBlock] : []),
      ...(enableTables ? [TableKit] : []),
    ],
    content,
    onUpdate: ({ editor }) => {
      const html = editor.getHTML();

      // Determine if content is effectively empty:
      // - Strip all HTML tags and whitespace to check for text
      // - If there's no text BUT there is at least one <img> tag, we treat it as non-empty
      const textContent = html.replace(/<[^>]*>/g, "").trim();
      const hasImage = /<img\b[^>]*src=["']?[^"'>]+["']?[^>]*>/i.test(html);

      if (textContent === "" && !hasImage) {
        // No text and no images → treat as empty
        onChange("");
      } else {
        // Has text or at least one image → keep the HTML
        onChange(html);
      }
    },
    onSelectionUpdate: ({ editor }) => {
      // Force re-render when selection changes
      forceUpdate({});
      if (!editor.isActive('table')) setShowTableMenu(false);
    },
    onFocus: () => {
      // Force re-render when editor gains focus
      forceUpdate({});
    },
    editorProps: {
      attributes: {
        class: 'focus:outline-hidden min-h-[200px] ProseMirror',
      },
    },
    // Every caller mounts the editor only after a click, never on the server,
    // so it can render on its first pass instead of after a blank frame.
    immediatelyRender: true,
  });

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (colorPickerRef.current && !colorPickerRef.current.contains(event.target as Node)) {
        setShowColorPicker(false);
      }
      if (linkInputRef.current && !linkInputRef.current.contains(event.target as Node)) {
        setShowLinkInput(false);
      }
      if (imageInputRef.current && !imageInputRef.current.contains(event.target as Node)) {
        setShowImageInput(false);
        setIsEditingImage(false);
        setImageUrl('');
      }
      if (tableMenuRef.current && !tableMenuRef.current.contains(event.target as Node)) {
        setShowTableMenu(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // Calculate character count from HTML content
  const getCharCount = (htmlContent: string) => {
    const textContent = htmlContent.replace(/<[^>]*>/g, '');
    return textContent.length;
  };

  useEffect(() => {
    if (!stickyWithinScrollContainer) return;
    if (!toolbarRef.current) return;

    const getScrollParent = (element: HTMLElement): HTMLElement | null => {
      let parent = element.parentElement;
      while (parent) {
        const styles = window.getComputedStyle(parent);
        const overflowY = styles.overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') {
          return parent;
        }
        parent = parent.parentElement;
      }
      return null;
    };

    const scrollParent = getScrollParent(toolbarRef.current);
    if (!scrollParent) return;

    const handleScroll = () => {
      if (!toolbarRef.current) return;
      const toolbarTop = toolbarRef.current.getBoundingClientRect().top;
      const parentTop = scrollParent.getBoundingClientRect().top;
      setIsToolbarFloating(toolbarTop <= parentTop + 1);
    };

    handleScroll();
    scrollParent.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleScroll);

    return () => {
      scrollParent.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
    };
  }, [stickyWithinScrollContainer]);

  const charCount = getCharCount(content);
  const isOverLimit = charLimit && charCount > charLimit;

  const addLink = () => {
    if (!editor) return;
    if (linkUrl) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: linkUrl }).run();
      setLinkUrl('');
      setShowLinkInput(false);
    }
  };

  const removeLink = () => {
    if (!editor) return;
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
  };

  const setColor = (color: string) => {
    if (!editor) return;
    editor.chain().focus().setColor(color).run();
    setShowColorPicker(false);
  };

  // Helper to get current paragraph alignment
  const getCurrentParagraphAlignment = (): string | null => {
    if (!editor) return null;
    const { state } = editor;
    const { selection } = state;
    const { $from } = selection;

    // Walk up from cursor to find nearest paragraph
    for (let depth = $from.depth; depth > 0; depth--) {
      const node = $from.node(depth);
      if (node.type.name === 'paragraph') {
        return node.attrs.textAlign || null;
      }
    }
    return null;
  };

  // Helper to check if current selection (including images) has specific alignment
  const isAlignmentActive = (alignment: 'left' | 'center' | 'right' | 'justify'): boolean => {
    if (!editor) return false;

    // Check normal text alignment first
    if (editor.isActive({ textAlign: alignment })) {
      return true;
    }

    // If image is selected, check the image's align attribute
    if (editor.isActive('image')) {
      const attrs = editor.getAttributes('image');
      return attrs.align === alignment;
    }

    return false;
  };

  // Helper to align content (text or images)
  const alignContent = (alignment: 'left' | 'center' | 'right' | 'justify') => {
    if (!editor) return;

    if (editor.isActive('image')) {
      // Update the image's align attribute directly
      (editor.chain() as any)
        .focus()
        .updateAttributes('image', { align: alignment })
        .run();
      forceUpdate({});
    } else {
      // Not an image, apply alignment normally
      editor.chain().focus().setTextAlign(alignment).run();
    }
  };

  // Helper to insert image with the current paragraph's alignment
  const insertImageWithAlignment = (src: string) => {
    if (!editor) return;

    const currentAlignment = getCurrentParagraphAlignment();

    // Insert image with alignment attribute
    (editor.chain() as any)
      .focus()
      .setImage({ src, align: currentAlignment })
      .run();
  };

  // Keep ref in sync for the image hook callback
  insertImageRef.current = insertImageWithAlignment;

  // Apply a display width to the selected image ('' or invalid = original size)
  const applyImageWidth = (value: string) => {
    if (!editor || !editor.isActive('image')) return;
    const width = normaliseImageWidth(value);
    (editor.chain() as any)
      .focus()
      .updateAttributes('image', { width })
      .run();
    setImageWidth(width ? String(width) : '');
    forceUpdate({});
  };

  const addImage = () => {
    if (!editor) return;
    if (!imageUrl) return;

    if (isEditingImage) {
      // Update existing image
      (editor.chain() as any)
        .focus()
        .updateAttributes('image', { src: imageUrl })
        .run();
      setIsEditingImage(false);
    } else {
      // Insert new image with current paragraph alignment
      insertImageWithAlignment(imageUrl);
    }

    setImageUrl('');
    setShowImageInput(false);
  };

  const removeImage = () => {
    if (!editor) return;
    (editor.chain() as any)
      .focus()
      .deleteSelection()
      .run();
    setIsEditingImage(false);
    setShowImageInput(false);
    setImageUrl('');
  };

  // Helper to remove hosted image with editor callback
  const handleRemoveHostedImage = async (src: string) => {
    await removeHostedImage(src, removeImage);
  };

  useImperativeHandle(ref, () => ({
    finalizeAssets,
    discardAssets,
    setContent: (html: string) => {
      editor?.commands.setContent(html || '', { emitUpdate: false });
    },
    appendContent: (html: string) => {
      editor?.chain().insertContentAt(editor.state.doc.content.size, html).focus('end').run();
    },
  }));

  if (!editor) {
    return null;
  }

  const hasPoll = enablePolls && findPoll(editor.state.doc) !== null;
  const inTable = enableTables && editor.isActive('table');

  // Each runs on the cell the cursor is in
  const tableActions = [
    { label: 'Row above', run: () => editor.chain().focus().addRowBefore().run() },
    { label: 'Row below', run: () => editor.chain().focus().addRowAfter().run() },
    { label: 'Delete row', run: () => editor.chain().focus().deleteRow().run() },
    { label: 'Column left', run: () => editor.chain().focus().addColumnBefore().run() },
    { label: 'Column right', run: () => editor.chain().focus().addColumnAfter().run() },
    { label: 'Delete column', run: () => editor.chain().focus().deleteColumn().run() },
    { label: 'Header row', run: () => editor.chain().focus().toggleHeaderRow().run() },
    { label: 'Delete table', run: () => editor.chain().focus().deleteTable().run(), destructive: true },
  ];

  const MenuButton = ({ 
    onClick, 
    isActive = false, 
    children, 
    title,
    className,
  }: { 
    onClick: () => void; 
    isActive?: boolean; 
    children: React.ReactNode; 
    title: string;
    className?: string;
  }) => (
    <Button
      type="button"
      variant={isActive ? "default" : "outline"}
      size="sm"
      onClick={onClick}
      title={title}
      className={`h-8 w-8 p-0 ${className ?? ""}`}
    >
      {children}
    </Button>
  );

  return (
    <div className={`border rounded-md ${className}`} ref={editorRef}>
      {/* Toolbar */}
      <div
        ref={toolbarRef}
        className={`border-b p-1 flex flex-wrap gap-[3px] items-center bg-card z-30 sticky ${
        // Below the fixed site header (57px) and breadcrumb bar (40px)
        stickyWithinScrollContainer ? 'top-[-20px]' : 'top-[97px]'
      } ${isToolbarFloating ? 'shadow-md' : 'shadow-xs'}`}>
        {/* Text formatting */}
        <MenuButton
          onClick={() => editor.chain().focus().toggleBold().run()}
          isActive={editor.isActive('bold')}
          title="Bold"
        >
          <HiMiniBold className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleItalic().run()}
          isActive={editor.isActive('italic')}
          title="Italic"
        >
          <LuItalic className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleUnderline().run()}
          isActive={editor.isActive('underline')}
          title="Underline"
        >
          <LuUnderline className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleStrike().run()}
          isActive={editor.isActive('strike')}
          title="Strikethrough"
        >
          <LuStrikethrough className="h-4 w-4" />
        </MenuButton>

        <div className="w-px h-6 bg-gray-300 mx-1" />

        {/* Headings */}
        <MenuButton
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
          isActive={editor.isActive('heading', { level: 1 })}
          title="Heading 1"
        >
          <LuHeading1 className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
          isActive={editor.isActive('heading', { level: 2 })}
          title="Heading 2"
        >
          <LuHeading2 className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
          isActive={editor.isActive('heading', { level: 3 })}
          title="Heading 3"
        >
          <LuHeading3 className="h-4 w-4" />
        </MenuButton>

        <div className="w-px h-6 bg-gray-300 mx-1" />

        {/* Lists */}
        <MenuButton
          onClick={() => editor.chain().focus().toggleBulletList().run()}
          isActive={editor.isActive('bulletList')}
          title="Bullet List"
        >
          <LuList className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
          isActive={editor.isActive('orderedList')}
          title="Numbered List"
        >
          <LuListOrdered className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => editor.chain().focus().toggleBlockquote().run()}
          isActive={editor.isActive('blockquote')}
          title="Quote"
        >
          <BiSolidQuoteRight className="h-4 w-4" />
        </MenuButton>

        <div className="w-px h-6 bg-gray-300 mx-1" />

        {/* Text alignment */}
        <MenuButton
          onClick={() => alignContent('left')}
          isActive={isAlignmentActive('left')}
          title="Align Left"
        >
          <LuAlignLeft className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => alignContent('center')}
          isActive={isAlignmentActive('center')}
          title="Align Center"
        >
          <LuAlignCenter className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => alignContent('right')}
          isActive={isAlignmentActive('right')}
          title="Align Right"
        >
          <LuAlignRight className="h-4 w-4" />
        </MenuButton>
        
        <MenuButton
          onClick={() => alignContent('justify')}
          isActive={isAlignmentActive('justify')}
          title="Justify"
        >
          <LuAlignJustify className="h-4 w-4" />
        </MenuButton>

        <div className="w-px h-6 bg-gray-300 mx-1" />

        {/* Color picker */}
        <div className="relative" ref={colorPickerRef}>
          <MenuButton
            onClick={() => setShowColorPicker(!showColorPicker)}
            title="Text Colour"
          >
            <LuPalette className="h-4 w-4" />
          </MenuButton>
          
          {showColorPicker && (
            <div className="absolute top-full left-1/2 transform -translate-x-1/2 mt-1 bg-card border rounded-md shadow-xl p-3 z-50 min-w-[120px]">
              <div className="grid grid-cols-3 gap-2 justify-items-center">
                {colors.map((color) => (
                  <button
                    type="button"
                    key={color.value}
                    onClick={() => setColor(color.value)}
                    className="w-8 h-8 rounded-sm border-2 border-border hover:border-gray-400 hover:scale-110 transition-all duration-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500 focus:ring-offset-1"
                    style={{ 
                      backgroundColor: color.value === 'inherit' ? 'transparent' : color.value,
                      borderColor: color.value === 'inherit' ? '#d1d5db' : color.value
                    }}
                    title={color.name}
                  >
                    {color.value === 'inherit' && (
                      <span className="text-xs text-muted-foreground">A</span>
                    )}
                  </button>
                ))}
              </div>
              <div className="mt-2 text-xs text-muted-foreground text-center">
                Click to apply color
              </div>
            </div>
          )}
        </div>

        <div className="w-px h-6 bg-gray-300 mx-1" />

        {/* Link & image controls */}
        <div className="flex items-center gap-1 ml-1">
          {/* Link controls */}
          {editor.isActive('link') ? (
            <MenuButton
              onClick={removeLink}
              className="border border-blue-500 text-blue-500 dark:border-blue-400 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/60"
              title="Remove Link"
            >
              <LuUnlink className="h-4 w-4" />
            </MenuButton>
          ) : (
            <MenuButton
              onClick={() => {
                setShowLinkInput((prev) => !prev);
                setShowImageInput(false);
              }}
              title="Add Link"
            >
              <LuLink className="h-4 w-4" />
            </MenuButton>
          )}

          {/* Image controls (optional) */}
          {enableImages === true && (
            editor.isActive('image') ? (
              <MenuButton
                onClick={() => {
                  const attrs = editor.getAttributes('image');
                  if (attrs.src) {
                    setImageWidth(attrs.width ? String(attrs.width) : '');
                    // If hosted on our storage, show removal menu instead of URL edit
                    if (isHostedImage(attrs.src)) {
                      setHostedImageToRemove(attrs.src);
                      setShowImageInput(true);
                      setIsEditingImage(false);
                      setImageUrl('');
                      setShowLinkInput(false);
                      return;
                    }
                    // Otherwise allow editing the hotlink
                    setImageUrl(attrs.src);
                    setIsEditingImage(true);
                    setShowImageInput(true);
                    setShowLinkInput(false);
                  }
                }}
                isActive={true}
                className="border border-blue-500 text-blue-500 dark:border-blue-400 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/60"
                title="Resize, Edit or Remove Image"
              >
                <LuImage className="h-4 w-4" />
              </MenuButton>
            ) : (
              <MenuButton
                onClick={() => {
                  setShowImageInput((prev) => !prev);
                  setShowLinkInput(false);
                  setIsEditingImage(false);
                  setImageUrl('');
                }}
                title="Insert Image from URL"
              >
                <LuImage className="h-4 w-4" />
              </MenuButton>
            )
          )}
        </div>

        {/* Tables: the button adds one, or edits the one the cursor is in */}
        {enableTables && (
          <div className="flex items-center" ref={tableMenuRef}>
            <div className="w-px h-6 bg-gray-300 mx-1" />
            <MenuButton
              onClick={() => {
                if (inTable) setShowTableMenu((prev) => !prev);
                else editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
              }}
              isActive={inTable}
              className={inTable ? 'border border-blue-500 text-blue-500 dark:border-blue-400 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/60' : undefined}
              title={inTable ? 'Edit Table' : 'Add Table'}
            >
              <LuTable className="h-4 w-4" />
            </MenuButton>

            {showTableMenu && (
              <div className="absolute top-full left-1/2 -translate-x-1/2 mt-1 bg-card border rounded-md shadow-xl p-2 z-50 w-[300px] max-w-[calc(100vw-2rem)] grid grid-cols-3 gap-1">
                {tableActions.map((action) => (
                  <Button
                    type="button"
                    key={action.label}
                    size="sm"
                    variant={action.destructive ? 'destructive' : 'outline'}
                    className="px-1 text-xs"
                    onClick={() => {
                      action.run();
                      if (action.destructive) setShowTableMenu(false);
                    }}
                  >
                    {action.label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* One poll per post: the button adds it, and removes it again */}
        {enablePolls && (
          <>
            <div className="w-px h-6 bg-gray-300 mx-1" />
            <MenuButton
              onClick={() => editor.chain().focus().togglePoll().run()}
              className={hasPoll ? 'bg-muted' : undefined}
              title={hasPoll ? 'Remove Poll' : 'Add Poll'}
            >
              <LuChartBar className="h-4 w-4" />
            </MenuButton>
          </>
        )}

        {/* Character count */}
        {charLimit && (
          <div className="flex flex-col items-center ml-auto text-xs font-mono">
            <span className={`leading-none ${isOverLimit ? 'text-red-500' : 'text-muted-foreground'}`}>
              {charCount}/{charLimit}
            </span>
            <span className={isOverLimit ? 'text-red-500' : 'text-muted-foreground'}>
              Characters
            </span>
          </div>
        )}

        {/* Link input */}
        {showLinkInput && (
          <div
            className="absolute top-full left-1/2 transform -translate-x-1/2 bg-card border rounded-md shadow-xl p-3 z-50 min-w-[300px]"
            ref={linkInputRef}
          >
            <div className="flex gap-2">
              <input
                type="url"
                placeholder="Enter URL..."
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                className="flex-1 px-3 py-1 border rounded-sm text-base md:text-sm"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addLink();
                  }
                }}
              />
              <Button type="button" size="sm" onClick={addLink}>Add</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setShowLinkInput(false)}>Cancel</Button>
            </div>
          </div>
        )}

        {/* Image input / actions (optional) */}
        {enableImages === true && showImageInput && (
          <div
            className="absolute top-full left-1/2 transform -translate-x-1/2 bg-card border rounded-md shadow-xl p-3 z-50 min-w-[300px]"
            ref={imageInputRef}
          >
            <div className="flex flex-col gap-2">
              {/* Display width (only when an existing image is selected) */}
              {editor.isActive('image') && (hostedImageToRemove || isEditingImage) && (
                <>
                  <label className="text-xs text-muted-foreground font-medium">
                    Display width
                  </label>
                  {editor.getAttributes('image').align === 'justify' ? (
                    <p className="text-xs text-muted-foreground">
                      Justify uses full width; display width is ignored.
                    </p>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-1">
                        {IMAGE_WIDTH_PRESETS.map((preset) => (
                          <Button
                            type="button"
                            key={preset.width}
                            size="sm"
                            variant={imageWidth === String(preset.width) ? 'default' : 'outline'}
                            onClick={() => applyImageWidth(String(preset.width))}
                            disabled={isUploadingImage}
                            title={`${preset.width}px`}
                          >
                            {preset.label}
                          </Button>
                        ))}
                        <Button
                          type="button"
                          size="sm"
                          variant={imageWidth === '' ? 'default' : 'outline'}
                          onClick={() => applyImageWidth('')}
                          disabled={isUploadingImage}
                        >
                          Original
                        </Button>
                      </div>
                      <div className="flex items-center border rounded-sm text-base md:text-sm focus-within:ring-1 focus-within:ring-ring">
                        <input
                          type="number"
                          min={1}
                          max={MAX_IMAGE_WIDTH}
                          placeholder="Custom width"
                          value={imageWidth}
                          onChange={(e) => setImageWidth(e.target.value)}
                          onBlur={(e) => applyImageWidth(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              applyImageWidth((e.target as HTMLInputElement).value);
                            }
                          }}
                          className="flex-1 min-w-0 px-3 py-1 bg-transparent focus:outline-hidden"
                          disabled={isUploadingImage}
                        />
                        <span className="pr-3 text-muted-foreground select-none" aria-hidden="true">
                          px
                        </span>
                      </div>
                    </>
                  )}
                  <div className="w-full h-px bg-border my-1" />
                </>
              )}

              {hostedImageToRemove ? (
                <>
                  <div className="text-sm font-medium text-muted-foreground">
                    Remove uploaded image?
                  </div>
                  <p className="text-xs text-muted-foreground">
                    This will delete the image from storage and remove it from the note.
                  </p>
                  <div className="flex gap-2 justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setHostedImageToRemove(null);
                        setShowImageInput(false);
                        setIsEditingImage(false);
                        setImageUrl('');
                      }}
                      disabled={isUploadingImage}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={() => {
                        if (hostedImageToRemove) {
                          void handleRemoveHostedImage(hostedImageToRemove);
                        }
                      }}
                      disabled={isUploadingImage}
                    >
                      Remove
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  {uploadsEnabled && !isEditingImage && (
                    <>
                      <label className="text-xs text-muted-foreground font-medium">
                        {imageLimit !== null
                          ? `Upload Image (${uploadedImageCount}/${imageLimit})`
                          : 'Upload Image'}
                      </label>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/webp,image/gif,image/avif,image/svg+xml,.heic,.heif,.avif,.svg"
                        onChange={handleFileUpload}
                        className="hidden"
                        disabled={isUploadingImage || imageLimitReached}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={isUploadingImage || imageLimitReached}
                        className="w-full"
                      >
                        {isUploadingImage
                          ? 'Uploading...'
                          : imageLimitReached
                            ? `Limit Reached (${imageLimit}/${imageLimit})`
                            : 'Choose File to Upload'}
                      </Button>
                      <p className="text-xs text-muted-foreground text-center">
                        Max 10MB • Resized to 900x900 if larger
                      </p>
                      <div className="w-full h-px bg-border my-1" />
                      <label className="text-xs text-muted-foreground font-medium">
                        Or enter Image URL (hotlink)
                      </label>
                    </>
                  )}
                  {(!uploadsEnabled || isEditingImage) && (
                    <label className="text-xs text-muted-foreground">
                      {isEditingImage ? 'Edit Image URL' : 'Image URL (hotlink)'}
                    </label>
                  )}
                  <input
                    type="url"
                    placeholder="Image URL (hotlink)..."
                    value={imageUrl}
                    onChange={(e) => setImageUrl(e.target.value)}
                    className="flex-1 px-3 py-1 border rounded-sm text-base md:text-sm"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addImage();
                      }
                      if (e.key === 'Escape') {
                        setShowImageInput(false);
                        setIsEditingImage(false);
                        setImageUrl('');
                      }
                    }}
                    autoFocus={!uploadsEnabled || isEditingImage}
                    disabled={isUploadingImage}
                  />
                  <div className="flex justify-between gap-2">
                    {isEditingImage && (
                      <Button
                        type="button"
                        size="sm" 
                        variant="destructive" 
                        onClick={removeImage}
                        disabled={isUploadingImage}
                      >
                        Remove
                      </Button>
                    )}
                    <div className="flex gap-2 ml-auto">
                      <Button
                        type="button"
                        size="sm" 
                        variant="outline" 
                        onClick={() => {
                          setShowImageInput(false);
                          setIsEditingImage(false);
                          setImageUrl('');
                        }}
                        disabled={isUploadingImage}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm" 
                        onClick={addImage}
                        disabled={isUploadingImage || !imageUrl}
                      >
                        {isEditingImage ? 'Update' : 'Insert'}
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

      </div>

      {/* Editor content */}
      <EditorContent editor={editor} />
    </div>
  );
}); 