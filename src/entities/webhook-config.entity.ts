import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ProjectEntity } from './project.entity';

@Entity('webhook_configs')
export class WebhookConfigEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar' })
  projectId!: string;

  @ManyToOne(() => ProjectEntity, (p) => p.webhooks, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'projectId' })
  project!: ProjectEntity;

  @Column({ type: 'varchar', length: 160 })
  name!: string;

  @Column({ type: 'varchar', length: 500 })
  targetUrl!: string;

  @Column({ type: 'varchar', length: 60, default: 'ALL' })
  eventType!: string; // AUDIT_COMPLETED | COMPARISON_COMPLETED | PROPOSAL_APPROVED | INBOUND_RECEIVED | ALL

  @Column({ type: 'boolean', default: true })
  active!: boolean;

  @Column({ type: 'varchar', length: 120, nullable: true })
  lastStatus!: string | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  lastTriggeredAt!: string | null;

  @CreateDateColumn()
  createdAt!: Date;
}
