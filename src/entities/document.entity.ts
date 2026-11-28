import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  OneToMany,
  JoinColumn,
} from 'typeorm';
import { ProjectEntity } from './project.entity';
import { DocumentChunkEntity } from './document-chunk.entity';

@Entity('documents')
export class DocumentEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar' })
  projectId!: string;

  @ManyToOne(() => ProjectEntity, (p) => p.documents, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'projectId' })
  project!: ProjectEntity;

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  @Column({ type: 'varchar', length: 255 })
  originalFilename!: string;

  @Column({ type: 'varchar', length: 120, default: 'text/plain' })
  mimeType!: string;

  @Column({ type: 'integer', default: 0 })
  sizeBytes!: number;

  @Column({ type: 'varchar', length: 500 })
  storagePath!: string;

  // Metadata de negocio editable por el usuario no técnico
  @Column({ type: 'varchar', length: 50, default: 'OTRO' })
  docType!: string; // BASES | EETT | ITEMIZADO | COTIZACION | PLANO | ACLARACION | OTRO

  @Column({ type: 'varchar', length: 180, default: 'Carga manual' })
  sourceOrigin!: string; // Ej: "Mandante", "Correo proveedor", "Webhook correo", "Mercado Público"

  @Column({ type: 'varchar', length: 120, default: 'General' })
  specialty!: string;

  @Column({ type: 'text', default: '' })
  notes!: string;

  // Versionado y clonado
  @Column({ type: 'integer', default: 1 })
  version!: number;

  @Column({ type: 'varchar', nullable: true })
  parentDocumentId!: string | null;

  // Resumen automático de qué cambió respecto a la versión anterior (Adendas / v2)
  @Column({ type: 'text', nullable: true })
  versionDiffSummary!: string | null;

  // Texto extraído (PDF, Markdown, CSV, JSON o descripción multimodal de plano)
  @Column({ type: 'text', default: '' })
  extractedText!: string;

  @Column({ type: 'boolean', default: false })
  indexedForRag!: boolean;

  @OneToMany(() => DocumentChunkEntity, (chunk) => chunk.document)
  chunks!: DocumentChunkEntity[];

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
